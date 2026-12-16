import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@egresscode/client-runtime/errors";
import {
  assessOpenAIKeyTransport,
  canLogoutProviderAccount,
  classifyGeminiAuthError,
  classifyOpenAIAuthError,
  classifyOpenAIProviderStatus,
  extractOpenAIConnectionTarget,
  formatOpenAITargetScope,
  GEMINI_API_KEY_MAX_LENGTH,
  GEMINI_API_KEY_METHOD_ID,
  GEMINI_API_KEYS_DOCS_URL,
  geminiAuthErrorMessage,
  geminiProviderStatusMessage,
  OPENAI_API_KEY_MAX_LENGTH,
  openAIActiveConnectionKey,
  openAIAuthErrorMessage,
  openAIProviderStatusMessage,
  resolveGeminiProviderStatus,
  resolveGeminiRefreshStatus,
  validateGeminiApiKeyInput,
  validateOpenAIApiKeyInput,
  type GeminiAuthErrorCode,
  type OpenAIAuthErrorCode,
} from "@egresscode/client-runtime/openai-provider";
import { resolveProviderInstanceEnabled } from "@egresscode/contracts";
import { m } from "~/i18n/messages";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@egresscode/client-runtime/state/runtime";
import type {
  EnvironmentId,
  ProviderAuthRespondInput,
  ProviderAuthResponse,
  ProviderInstanceId,
  ServerProvider,
} from "@egresscode/contracts";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from "react";
import { CopyIcon } from "lucide-react";

import { writeTextToClipboard } from "../../hooks/useCopyToClipboard";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { isWebUrl } from "../../browser/webUrl";
import { ensureLocalApi } from "../../localApi";
import { useEnvironmentPresentation } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { readPreparedConnection, usePreparedConnection } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { SettingsRow } from "./settingsLayout";
import { RedactedSensitiveText } from "./RedactedSensitiveText";

const ProviderAuthTerminal = lazy(() => import("./ProviderAuthTerminal"));

async function runWithFinalizer<T, R>(
  run: () => Promise<T>,
  onSuccess: (result: T) => R,
  onError: (error: unknown) => R,
  onFinally: () => void,
): Promise<R> {
  try {
    return onSuccess(await run());
  } catch (error) {
    return onError(error);
  } finally {
    onFinally();
  }
}

function OpenAIAuthenticationSection({
  environmentId,
  environmentLabel,
  instanceId,
  provider,
  readOnly,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly instanceId: ProviderInstanceId;
  readonly provider: ServerProvider;
  readonly readOnly: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const target = { environmentId, input: { instanceId } };
  const query = useEnvironmentQuery(serverEnvironment.providerAuthState(target), messages);
  const { presentation } = useEnvironmentPresentation(environmentId);
  const prepared = usePreparedConnection(environmentId);
  const instanceConfig = useEnvironmentSettings(
    environmentId,
    (settings) => settings.providerInstances?.[instanceId]?.config,
  );
  const commands = { reportFailure: false, reportDefect: false };
  const start = useAtomCommand(serverEnvironment.startProviderAuth, commands);
  const respond = useAtomCommand(serverEnvironment.respondProviderAuth, commands);
  const cancel = useAtomCommand(serverEnvironment.cancelProviderAuth, commands);
  const logout = useAtomCommand(serverEnvironment.logoutProviderAuth, commands);
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, commands);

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

  const apiKeyInputRef = useRef<HTMLInputElement | null>(null);
  const primaryActionRef = useRef<HTMLButtonElement | null>(null);
  const pendingRef = useRef(false);
  const mountedRef = useRef(true);
  const sessionEpochRef = useRef(0);

  const [pending, setPending] = useState(false);
  const [testing, setTesting] = useState(false);
  const [errorCode, setErrorCode] = useState<OpenAIAuthErrorCode | null>(null);
  const [testFeedback, setTestFeedback] = useState<{
    readonly tone: "status" | "alert";
    readonly text: string;
  } | null>(null);

  const auth = query.data;
  const interaction = auth?.interaction;
  const activeFlowId = auth?.flowId ?? null;
  const activeInteractionId = interaction?.id ?? null;
  const active =
    auth?.phase === "starting" || auth?.phase === "waiting" || auth?.phase === "verifying";
  const signedIn =
    provider.auth.status === "authenticated" ||
    (provider.auth.status === "unknown" && auth?.phase === "succeeded");

  const isConnected = presentation?.connection.phase === "connected";
  const activeConnection = isConnected && prepared._tag === "Some" ? prepared.value : null;
  const transport = assessOpenAIKeyTransport(presentation?.entry, activeConnection, {
    connected: isConnected,
  });
  const activeConnectionKey = openAIActiveConnectionKey(isConnected, activeConnection);
  const targetScope = formatOpenAITargetScope(extractOpenAIConnectionTarget(instanceConfig));
  const destinationSummary = targetScope
    ? gt("{environment} ({scope})", { environment: environmentLabel, scope: targetScope })
    : environmentLabel;

  const statusKind = classifyOpenAIProviderStatus(provider, auth);
  const statusDescription = openAIProviderStatusMessage(
    statusKind,
    { environmentLabel, modelCount: provider.models.length },
    messages,
  );
  const canManageAuth = !readOnly && canStart && canRespond;
  const canRemoveKey =
    !readOnly &&
    !active &&
    canLogoutPermission &&
    canLogoutProviderAccount(provider, signedIn) &&
    auth !== null;
  const canTestConnection =
    !active && !pending && !testing && canRefresh && provider.enabled && signedIn;
  const controlsDisabled = readOnly || pending || testing || query.error !== null;

  const latestSnapshot = {
    environmentId,
    instanceId,
    readOnly,
    providerEnabled: provider.enabled,
    canStart,
    canRespond,
    canCancel,
    canRemoveKey,
    controlsDisabled,
    isConnected,
    entry: presentation?.entry,
    activeConnection,
    activeConnectionKey,
    activeFlowId,
    activeInteractionId,
    interactionType: interaction?.type ?? null,
    hasAuth: auth !== null,
  };
  const latestRef = useRef(latestSnapshot);
  // oxlint-disable-next-line eccode/no-unreasoned-state-sync -- keeps latest render snapshot available to async confirm and submit handlers
  useLayoutEffect(() => {
    latestRef.current = latestSnapshot;
  });

  function recheckLiveTransport() {
    const latest = latestRef.current;
    if (!latest.isConnected || latest.activeConnection === null) {
      return assessOpenAIKeyTransport(latest.entry, null, { connected: false });
    }
    const livePrepared = readPreparedConnection(latest.environmentId);
    if (livePrepared === null) {
      return assessOpenAIKeyTransport(latest.entry, null, { connected: false });
    }
    if (openAIActiveConnectionKey(true, livePrepared) !== latest.activeConnectionKey) {
      return assessOpenAIKeyTransport(latest.entry, null, { connected: false });
    }
    return assessOpenAIKeyTransport(latest.entry, livePrepared, {
      connected: latest.isConnected,
    });
  }

  function clearNativeInputSynchronously() {
    if (apiKeyInputRef.current) {
      apiKeyInputRef.current.value = "";
    }
  }

  const credentialsKey = `${activeFlowId ?? ""}:${activeInteractionId ?? ""}`;
  const sessionBoundaryKey = `${environmentId}:${instanceId}:${credentialsKey}:${activeConnectionKey}:${transport.allowed ? "1" : "0"}`;
  const lastBoundaryKeyRef = useRef<string | null>(null);
  const shouldFocusInput =
    interaction?.type === "credentials" && !controlsDisabled && transport.allowed && canManageAuth;

  // oxlint-disable-next-line eccode/no-unreasoned-state-sync -- clears the uncontrolled password DOM node on unmount, route changes, and interaction switches
  useEffect(() => {
    mountedRef.current = true;
    lastBoundaryKeyRef.current = sessionBoundaryKey;
    const input = apiKeyInputRef.current;
    if (input) {
      input.value = "";
    }
    sessionEpochRef.current += 1;
    return () => {
      mountedRef.current = false;
      sessionEpochRef.current += 1;
      if (apiKeyInputRef.current) {
        apiKeyInputRef.current.value = "";
      }
    };
  }, [sessionBoundaryKey]);

  // oxlint-disable-next-line eccode/no-unreasoned-state-sync -- moves DOM focus into the uncontrolled password field when credentials entry opens
  useEffect(() => {
    if (shouldFocusInput && credentialsKey.length > 0) {
      apiKeyInputRef.current?.focus();
    }
  }, [shouldFocusInput, credentialsKey]);

  async function runGuarded(command: () => Promise<AtomCommandResult<unknown, unknown>>) {
    if (pendingRef.current) return false;
    pendingRef.current = true;
    const epoch = sessionEpochRef.current;
    setPending(true);
    setErrorCode(null);
    setTestFeedback(null);
    return await runWithFinalizer(
      command,
      (result) => {
        if (!mountedRef.current || epoch !== sessionEpochRef.current) {
          return false;
        }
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

  async function handleStartOrChange() {
    const initial = latestRef.current;
    if (
      !initial.canStart ||
      initial.controlsDisabled ||
      !initial.providerEnabled ||
      !initial.hasAuth
    ) {
      return;
    }
    if (!recheckLiveTransport().allowed) {
      setErrorCode("unprotected_transport");
      return;
    }
    const startEpoch = sessionEpochRef.current;
    const startEnvironmentId = initial.environmentId;
    const startInstanceId = initial.instanceId;
    const startRouteKey = initial.activeConnectionKey;
    if (signedIn) {
      const confirmed = await ensureLocalApi().dialogs.confirm(
        gt(
          "Replace the OpenAI API key on {destination}? Running OpenAI sessions stop immediately. Your current key stays saved if verification of the new key fails.",
          { destination: destinationSummary },
        ),
      );
      if (!confirmed || !mountedRef.current) return;
    }
    const current = latestRef.current;
    if (!recheckLiveTransport().allowed) {
      setErrorCode("unprotected_transport");
      return;
    }
    if (
      sessionEpochRef.current !== startEpoch ||
      current.environmentId !== startEnvironmentId ||
      current.instanceId !== startInstanceId ||
      current.activeConnectionKey !== startRouteKey
    ) {
      setErrorCode("stale_session");
      return;
    }
    if (current.controlsDisabled || !current.providerEnabled || !current.hasAuth) return;
    if (!current.canStart || current.readOnly) {
      setErrorCode("permission_denied");
      return;
    }
    await runGuarded(() =>
      start({ environmentId: current.environmentId, input: { instanceId: current.instanceId } }),
    );
  }

  async function handleCancel() {
    clearNativeInputSynchronously();
    const current = latestRef.current;
    if (!current.activeFlowId || !current.canCancel) {
      primaryActionRef.current?.focus();
      return;
    }
    const flowId = current.activeFlowId;
    await runGuarded(() =>
      cancel({
        environmentId: current.environmentId,
        input: { instanceId: current.instanceId, flowId },
      }),
    );
    if (mountedRef.current) {
      primaryActionRef.current?.focus();
    }
  }

  async function handleSubmitApiKey(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const rawValue = apiKeyInputRef.current?.value ?? "";
    // Always clear the uncontrolled DOM value synchronously, even on invalid or blocked submits.
    clearNativeInputSynchronously();

    const current = latestRef.current;
    if (!mountedRef.current || pendingRef.current || current.controlsDisabled) return;
    if (!current.canRespond || current.readOnly) {
      setErrorCode("permission_denied");
      return;
    }
    if (!recheckLiveTransport().allowed) {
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

    const validated = validateOpenAIApiKeyInput(rawValue);
    if (!validated.ok) {
      setErrorCode("invalid_key_format");
      return;
    }

    if (!recheckLiveTransport().allowed) {
      setErrorCode("unprotected_transport");
      return;
    }

    const flowId = current.activeFlowId;
    const interactionId = current.activeInteractionId;
    const apiKey = validated.apiKey;
    const ok = await runGuarded(() =>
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
    if (ok && mountedRef.current) {
      primaryActionRef.current?.focus();
    }
  }

  async function handleRemoveKey() {
    const initial = latestRef.current;
    if (!initial.canRemoveKey || initial.controlsDisabled) return;
    const removeEpoch = sessionEpochRef.current;
    const removeEnvironmentId = initial.environmentId;
    const removeInstanceId = initial.instanceId;
    const confirmed = await ensureLocalApi().dialogs.confirm(
      gt(
        "Remove the OpenAI API key for {provider} on {destination}? Running OpenAI sessions will stop and discovered models will clear. Thread history is kept.",
        {
          provider: provider.displayName ?? provider.driver,
          destination: destinationSummary,
        },
      ),
    );
    if (!confirmed || !mountedRef.current) return;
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
    clearNativeInputSynchronously();
    await runGuarded(() =>
      logout({
        environmentId: current.environmentId,
        input: { instanceId: current.instanceId },
      }),
    );
  }

  async function handleTestConnection() {
    if (!canTestConnection || pendingRef.current) return;
    pendingRef.current = true;
    const epoch = sessionEpochRef.current;
    setTesting(true);
    setErrorCode(null);
    setTestFeedback(null);
    await runWithFinalizer(
      // Omit refreshModels so the server performs a single verification/discovery probe.
      () => refreshProviders({ environmentId, input: { instanceId } }),
      (result) => {
        if (!mountedRef.current || epoch !== sessionEpochRef.current) return;
        if (result._tag !== "Success") {
          setErrorCode(classifyOpenAIAuthError(squashAtomCommandFailure(result)));
          return;
        }
        const updated = result.value.providers.find((entry) => entry.instanceId === instanceId);
        const nextStatus = updated ? classifyOpenAIProviderStatus(updated, auth) : statusKind;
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
              { environmentLabel, modelCount: updated?.models.length ?? 0 },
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
      : query.error !== null
        ? openAIAuthErrorMessage("unreachable", messages)
        : auth?.phase === "failed"
          ? openAIAuthErrorMessage(classifyOpenAIAuthError(auth.message ?? ""), messages)
          : null;

  return (
    <SettingsRow
      title={gt("OpenAI API key")}
      description={
        <span className="grid gap-1">
          <span role="status">{statusDescription}</span>
          <span className="text-xs text-muted-foreground">
            {gt("Destination: {destination}. Stored per instance on the target server.", {
              destination: destinationSummary,
            })}
          </span>
        </span>
      }
      control={
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          {active && activeFlowId ? (
            <Button
              size="sm"
              variant="ghost-muted"
              aria-label={gt("Cancel API key entry")}
              disabled={controlsDisabled || !canCancel}
              onClick={() => void handleCancel()}
            >
              <T>Cancel</T>
            </Button>
          ) : (
            <Button
              ref={primaryActionRef}
              size="sm"
              variant="outline"
              disabled={
                controlsDisabled || !canStart || !provider.enabled || !auth || !transport.allowed
              }
              onClick={() => void handleStartOrChange()}
            >
              {signedIn ? gt("Change API key") : gt("Add API key")}
            </Button>
          )}
          {!active && signedIn ? (
            <Button
              size="sm"
              variant="outline"
              disabled={!canTestConnection}
              onClick={() => void handleTestConnection()}
            >
              {testing ? gt("Testing...") : gt("Test connection")}
            </Button>
          ) : null}
          {canRemoveKey ? (
            <Button
              size="sm"
              variant="ghost"
              disabled={controlsDisabled}
              onClick={() => void handleRemoveKey()}
            >
              <T>Remove key</T>
            </Button>
          ) : null}
        </div>
      }
    >
      {!transport.allowed ? (
        <p role="alert" className="py-2 text-xs text-destructive">
          {openAIAuthErrorMessage("unprotected_transport", messages)}
        </p>
      ) : null}
      {interaction?.type === "credentials" && transport.allowed ? (
        <form
          className="grid gap-2 py-2 text-sm leading-normal"
          onSubmit={(event) => void handleSubmitApiKey(event)}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              void handleCancel();
            }
          }}
        >
          <p className="text-xs text-muted-foreground">
            {gt(
              "Paste an OpenAI API key for {destination}. The key is verified before saving and is never kept in browser storage or drafts.",
              { destination: destinationSummary },
            )}
          </p>
          <label htmlFor={`openai-api-key-${instanceId}`} className="grid gap-1">
            <span>
              <T>API key</T>
            </span>
            <Input
              ref={apiKeyInputRef}
              id={`openai-api-key-${instanceId}`}
              name="apiKey"
              nativeInput
              size="sm"
              type="password"
              autoComplete="off"
              spellCheck={false}
              defaultValue=""
              disabled={controlsDisabled || !canRespond}
              maxLength={OPENAI_API_KEY_MAX_LENGTH}
              placeholder="sk-..."
            />
          </label>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="submit"
              size="sm"
              variant="outline"
              disabled={controlsDisabled || !canRespond}
            >
              {pending ? gt("Verifying...") : gt("Verify and save")}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost-muted"
              disabled={controlsDisabled || !canCancel}
              onClick={() => void handleCancel()}
            >
              <T>Cancel</T>
            </Button>
          </div>
        </form>
      ) : null}
      {testFeedback ? (
        <p
          role={testFeedback.tone}
          className={
            testFeedback.tone === "alert"
              ? "py-2 text-xs text-destructive"
              : "py-2 text-xs text-muted-foreground"
          }
        >
          {testFeedback.text}
        </p>
      ) : null}
      {displayedError ? (
        <p role="alert" className="py-2 text-xs text-destructive">
          {displayedError}
        </p>
      ) : null}
    </SettingsRow>
  );
}

function GeminiAuthenticationSection({
  environmentId,
  environmentLabel,
  instanceId,
  provider,
  readOnly,
  autoStart = false,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly instanceId: ProviderInstanceId;
  readonly provider: ServerProvider;
  readonly readOnly: boolean;
  readonly autoStart?: boolean | undefined;
}) {
  const gt = useGT();
  const messages = useMessages();
  const target = { environmentId, input: { instanceId } };
  const query = useEnvironmentQuery(serverEnvironment.providerAuthState(target), messages);
  const { presentation } = useEnvironmentPresentation(environmentId);
  const prepared = usePreparedConnection(environmentId);
  const configuredInstance = useEnvironmentSettings(environmentId, (settings) => {
    const instances = settings.providerInstances;
    return instances && Object.hasOwn(instances, instanceId) ? instances[instanceId] : undefined;
  });
  const commands = { reportFailure: false, reportDefect: false };
  const start = useAtomCommand(serverEnvironment.startProviderAuth, commands);
  const respond = useAtomCommand(serverEnvironment.respondProviderAuth, commands);
  const cancel = useAtomCommand(serverEnvironment.cancelProviderAuth, commands);
  const logout = useAtomCommand(serverEnvironment.logoutProviderAuth, commands);
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, commands);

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

  const apiKeyInputRef = useRef<HTMLInputElement | null>(null);
  const primaryActionRef = useRef<HTMLButtonElement | null>(null);
  const pendingRef = useRef(false);
  const mountedRef = useRef(true);
  const sessionEpochRef = useRef(0);
  const autoStartedTargetRef = useRef<string | null>(null);

  const [pending, setPending] = useState(false);
  const [testing, setTesting] = useState(false);
  const [errorState, setErrorState] = useState<{
    readonly boundary: string;
    readonly code: GeminiAuthErrorCode;
  } | null>(null);
  const [testFeedbackState, setTestFeedbackState] = useState<{
    readonly boundary: string;
    readonly tone: "status" | "alert";
    readonly text: string;
  } | null>(null);

  const auth = query.data;
  const interaction = auth?.interaction;
  const activeFlowId = auth?.flowId ?? null;
  const activeInteractionId = interaction?.id ?? null;
  const active =
    auth?.phase === "starting" || auth?.phase === "waiting" || auth?.phase === "verifying";

  const resolvedStatus = resolveGeminiProviderStatus({
    provider,
    expectedInstanceId: instanceId,
    ...(configuredInstance !== undefined
      ? { configuredInstance }
      : { configuredAuthMode: "api-key" }),
    authState: auth,
  });
  const effectiveEnabled =
    configuredInstance !== undefined
      ? resolveProviderInstanceEnabled(configuredInstance) && provider.enabled
      : provider.enabled;
  const signedIn =
    resolvedStatus.isVerified ||
    (provider.auth.status === "authenticated" && provider.auth.type === "api-key") ||
    (provider.auth.status === "unknown" && auth?.phase === "succeeded");
  const hasRemovableKey =
    provider.auth.canLogout === true || signedIn || resolvedStatus.kind === "corrupt_credentials";

  const isConnected = presentation?.connection.phase === "connected";
  const activeConnection = isConnected && prepared._tag === "Some" ? prepared.value : null;
  const transport = assessOpenAIKeyTransport(presentation?.entry, activeConnection, {
    connected: isConnected,
  });
  const activeConnectionKey = openAIActiveConnectionKey(isConnected, activeConnection);

  const statusDescription = geminiProviderStatusMessage(
    resolvedStatus.kind,
    {
      environmentLabel,
      authMode: "api-key",
      modelCount: resolvedStatus.verifiedModels.length,
    },
    messages,
  );
  const canManageAuth = !readOnly && canStart && canRespond;
  const canRemoveKey =
    !readOnly && !active && canLogoutPermission && hasRemovableKey && auth !== null;
  const canTestConnection =
    !active && !pending && !testing && canRefresh && effectiveEnabled && signedIn;
  const controlsDisabled = readOnly || pending || testing || query.error !== null;

  const latestSnapshot = {
    environmentId,
    instanceId,
    readOnly,
    providerEnabled: effectiveEnabled,
    canStart,
    canRespond,
    canCancel,
    canRemoveKey,
    controlsDisabled,
    isConnected,
    entry: presentation?.entry,
    activeConnection,
    activeConnectionKey,
    activeFlowId,
    activeInteractionId,
    interactionType: interaction?.type ?? null,
    hasAuth: auth !== null,
  };
  const latestRef = useRef(latestSnapshot);
  // oxlint-disable-next-line eccode/no-unreasoned-state-sync -- keeps latest render snapshot available to async confirm and submit handlers
  useLayoutEffect(() => {
    latestRef.current = latestSnapshot;
  });

  function recheckLiveTransport() {
    const latest = latestRef.current;
    if (!latest.isConnected || latest.activeConnection === null) {
      return assessOpenAIKeyTransport(latest.entry, null, { connected: false });
    }
    const livePrepared = readPreparedConnection(latest.environmentId);
    if (livePrepared === null) {
      return assessOpenAIKeyTransport(latest.entry, null, { connected: false });
    }
    if (openAIActiveConnectionKey(true, livePrepared) !== latest.activeConnectionKey) {
      return assessOpenAIKeyTransport(latest.entry, null, { connected: false });
    }
    return assessOpenAIKeyTransport(latest.entry, livePrepared, {
      connected: latest.isConnected,
    });
  }

  function clearNativeInputSynchronously() {
    if (apiKeyInputRef.current) {
      apiKeyInputRef.current.value = "";
    }
  }

  const credentialsKey = `${activeFlowId ?? ""}:${activeInteractionId ?? ""}`;
  const sessionBoundaryKey = `${environmentId}:${instanceId}:${credentialsKey}:${activeConnectionKey}:${transport.allowed ? "1" : "0"}`;
  const lastBoundaryKeyRef = useRef<string | null>(null);
  const errorCode = errorState?.boundary === sessionBoundaryKey ? errorState.code : null;
  const testFeedback =
    testFeedbackState?.boundary === sessionBoundaryKey ? testFeedbackState : null;
  const setErrorCode = (code: GeminiAuthErrorCode | null) =>
    setErrorState(code === null ? null : { boundary: sessionBoundaryKey, code });
  const setTestFeedback = (
    feedback: { readonly tone: "status" | "alert"; readonly text: string } | null,
  ) =>
    setTestFeedbackState(feedback === null ? null : { boundary: sessionBoundaryKey, ...feedback });
  const shouldFocusInput =
    interaction?.type === "credentials" && !controlsDisabled && transport.allowed && canManageAuth;

  // oxlint-disable-next-line eccode/no-unreasoned-state-sync -- clears the uncontrolled password DOM node on unmount, route changes, and interaction switches
  useEffect(() => {
    mountedRef.current = true;
    lastBoundaryKeyRef.current = sessionBoundaryKey;
    const input = apiKeyInputRef.current;
    if (input) {
      input.value = "";
    }
    sessionEpochRef.current += 1;
    return () => {
      mountedRef.current = false;
      sessionEpochRef.current += 1;
      if (apiKeyInputRef.current) {
        apiKeyInputRef.current.value = "";
      }
    };
  }, [sessionBoundaryKey]);

  // oxlint-disable-next-line eccode/no-unreasoned-state-sync -- moves DOM focus into the uncontrolled password field when credentials entry opens
  useEffect(() => {
    if (shouldFocusInput && credentialsKey.length > 0) {
      apiKeyInputRef.current?.focus();
    }
  }, [shouldFocusInput, credentialsKey]);

  async function runGuarded(command: () => Promise<AtomCommandResult<unknown, unknown>>) {
    if (pendingRef.current) return false;
    pendingRef.current = true;
    const epoch = sessionEpochRef.current;
    setPending(true);
    setErrorCode(null);
    setTestFeedback(null);
    return await runWithFinalizer(
      command,
      (result) => {
        if (!mountedRef.current || epoch !== sessionEpochRef.current) {
          return false;
        }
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
      (err) => {
        if (mountedRef.current && epoch === sessionEpochRef.current) {
          setErrorCode(classifyGeminiAuthError(err));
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
  // oxlint-disable-next-line eccode/no-unreasoned-state-sync -- opens the masked Google Cloud API key input once when entering the post-create wizard step
  useEffect(() => {
    if (
      !autoStart ||
      autoStartedTargetRef.current === autoStartKey ||
      readOnly ||
      !canStart ||
      !canRespond ||
      !effectiveEnabled ||
      !auth ||
      auth.phase !== "idle" ||
      signedIn ||
      !transport.allowed ||
      query.error !== null ||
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
      .catch((err) => {
        if (mountedRef.current && epoch === sessionEpochRef.current) {
          setErrorState({
            boundary: sessionBoundaryKey,
            code: classifyGeminiAuthError(err),
          });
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
    effectiveEnabled,
    auth,
    signedIn,
    transport.allowed,
    query.error,
    environmentId,
    instanceId,
    sessionBoundaryKey,
    start,
  ]);

  async function handleStartOrChange() {
    const initial = latestRef.current;
    if (
      !initial.canStart ||
      initial.controlsDisabled ||
      !initial.providerEnabled ||
      !initial.hasAuth
    ) {
      return;
    }
    if (!recheckLiveTransport().allowed) {
      setErrorCode("unprotected_transport");
      return;
    }
    const startEpoch = sessionEpochRef.current;
    const startEnvironmentId = initial.environmentId;
    const startInstanceId = initial.instanceId;
    const startRouteKey = initial.activeConnectionKey;
    if (signedIn) {
      const confirmed = await ensureLocalApi().dialogs.confirm(
        gt(
          "Replace the Google Cloud API key on {environment}? Your current key stays saved if verification of the new key fails.",
          { environment: environmentLabel },
        ),
      );
      if (!confirmed || !mountedRef.current) return;
    }
    const current = latestRef.current;
    if (!recheckLiveTransport().allowed) {
      setErrorCode("unprotected_transport");
      return;
    }
    if (
      sessionEpochRef.current !== startEpoch ||
      current.environmentId !== startEnvironmentId ||
      current.instanceId !== startInstanceId ||
      current.activeConnectionKey !== startRouteKey
    ) {
      setErrorCode("stale_session");
      return;
    }
    if (current.controlsDisabled || !current.providerEnabled || !current.hasAuth) return;
    if (!current.canStart || current.readOnly) {
      setErrorCode("permission_denied");
      return;
    }
    await runGuarded(() =>
      start({
        environmentId: current.environmentId,
        input: { instanceId: current.instanceId, methodId: GEMINI_API_KEY_METHOD_ID },
      }),
    );
  }

  async function handleCancel() {
    clearNativeInputSynchronously();
    const current = latestRef.current;
    if (!current.activeFlowId || !current.canCancel) {
      primaryActionRef.current?.focus();
      return;
    }
    const flowId = current.activeFlowId;
    await runGuarded(() =>
      cancel({
        environmentId: current.environmentId,
        input: { instanceId: current.instanceId, flowId },
      }),
    );
    if (mountedRef.current) {
      primaryActionRef.current?.focus();
    }
  }

  async function handleSubmitApiKey(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const rawValue = apiKeyInputRef.current?.value ?? "";
    clearNativeInputSynchronously();

    const current = latestRef.current;
    if (!mountedRef.current || pendingRef.current || current.controlsDisabled) return;
    if (!current.canRespond || current.readOnly) {
      setErrorCode("permission_denied");
      return;
    }
    if (!recheckLiveTransport().allowed) {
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

    if (!recheckLiveTransport().allowed) {
      setErrorCode("unprotected_transport");
      return;
    }

    const flowId = current.activeFlowId;
    const interactionId = current.activeInteractionId;
    const apiKey = validated.apiKey;
    const ok = await runGuarded(() =>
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
    if (ok && mountedRef.current) {
      primaryActionRef.current?.focus();
    }
  }

  async function handleRemoveKey() {
    const initial = latestRef.current;
    if (!initial.canRemoveKey || initial.controlsDisabled) return;
    const removeEpoch = sessionEpochRef.current;
    const removeEnvironmentId = initial.environmentId;
    const removeInstanceId = initial.instanceId;
    const confirmed = await ensureLocalApi().dialogs.confirm(
      gt(
        "Remove the Google Cloud API key for {provider} on {environment}? Verified express models will clear. Thread history is kept.",
        {
          provider: provider.displayName ?? "Gemini API",
          environment: environmentLabel,
        },
      ),
    );
    if (!confirmed || !mountedRef.current) return;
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
    clearNativeInputSynchronously();
    await runGuarded(() =>
      logout({
        environmentId: current.environmentId,
        input: { instanceId: current.instanceId },
      }),
    );
  }

  async function handleTestConnection() {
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
          setErrorCode(classifyGeminiAuthError(squashAtomCommandFailure(result)));
          return;
        }
        const updated = result.value.providers.find((entry) => entry.instanceId === instanceId);
        const updatedStatus = resolveGeminiRefreshStatus({
          provider: updated,
          expectedInstanceId: instanceId,
          ...(configuredInstance !== undefined
            ? { configuredInstance }
            : { configuredAuthMode: "api-key" }),
        });
        setTestFeedback({
          tone: updatedStatus.kind === "ready" ? "status" : "alert",
          text: geminiProviderStatusMessage(
            updatedStatus.kind,
            {
              environmentLabel,
              authMode: "api-key",
              modelCount: updatedStatus.verifiedModels.length,
            },
            messages,
          ),
        });
      },
      (err) => {
        if (mountedRef.current && epoch === sessionEpochRef.current) {
          setErrorCode(classifyGeminiAuthError(err));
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
      ? geminiAuthErrorMessage(errorCode, messages)
      : query.error !== null
        ? geminiAuthErrorMessage("unreachable", messages)
        : auth?.phase === "failed"
          ? geminiAuthErrorMessage(classifyGeminiAuthError(auth.message ?? ""), messages)
          : null;

  return (
    <SettingsRow
      title={gt("Google Cloud API key")}
      description={
        <span className="grid gap-1">
          <span role="status">{statusDescription}</span>
          <span className="text-xs text-muted-foreground">
            <T>
              Uses Google Cloud Vertex AI express mode on <Var>{environmentLabel}</Var> with no
              project ID or Google Cloud CLI required. Stored encrypted on the host.{" "}
              <a
                href={GEMINI_API_KEYS_DOCS_URL}
                target="_blank"
                rel="noreferrer"
                className="underline hover:text-foreground"
              >
                Google Cloud API key docs
              </a>
            </T>
          </span>
          {resolvedStatus.verifiedModels.length > 0 ? (
            <span className="text-xs text-muted-foreground">
              {gt("Verified models: {models}", {
                models: resolvedStatus.verifiedModels.join(", "),
              })}
            </span>
          ) : null}
        </span>
      }
      control={
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          {active && activeFlowId ? (
            <Button
              size="sm"
              variant="ghost-muted"
              aria-label={gt("Cancel API key entry")}
              disabled={controlsDisabled || !canCancel}
              onClick={() => void handleCancel()}
            >
              <T>Cancel</T>
            </Button>
          ) : (
            <Button
              ref={primaryActionRef}
              size="sm"
              variant="outline"
              disabled={
                controlsDisabled || !canStart || !effectiveEnabled || !auth || !transport.allowed
              }
              onClick={() => void handleStartOrChange()}
            >
              {signedIn ? gt("Change API key") : gt("Add API key")}
            </Button>
          )}
          {!active && signedIn ? (
            <Button
              size="sm"
              variant="outline"
              disabled={!canTestConnection}
              onClick={() => void handleTestConnection()}
            >
              {testing ? gt("Testing...") : gt("Test access")}
            </Button>
          ) : null}
          {canRemoveKey ? (
            <Button
              size="sm"
              variant="ghost"
              disabled={controlsDisabled}
              onClick={() => void handleRemoveKey()}
            >
              <T>Remove key</T>
            </Button>
          ) : null}
        </div>
      }
    >
      {!transport.allowed ? (
        <p role="alert" className="py-2 text-xs text-destructive">
          {geminiAuthErrorMessage("unprotected_transport", messages)}
        </p>
      ) : null}
      {interaction?.type === "credentials" && transport.allowed ? (
        <form
          className="grid gap-2 py-2 text-sm leading-normal"
          onSubmit={(event) => void handleSubmitApiKey(event)}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              void handleCancel();
            }
          }}
        >
          <p className="text-xs text-muted-foreground">
            {gt(
              "Paste a Google Cloud API key for Vertex AI express mode on {environment}. Verified before saving and never kept in browser storage or drafts.",
              { environment: environmentLabel },
            )}
          </p>
          <label htmlFor={`gemini-api-key-${instanceId}`} className="grid gap-1">
            <span>
              <T>Google Cloud API key</T>
            </span>
            <Input
              ref={apiKeyInputRef}
              id={`gemini-api-key-${instanceId}`}
              name="apiKey"
              nativeInput
              size="sm"
              type="password"
              autoComplete="off"
              spellCheck={false}
              defaultValue=""
              disabled={controlsDisabled || !canRespond}
              maxLength={GEMINI_API_KEY_MAX_LENGTH}
              placeholder={gt("Paste Google Cloud API key")}
            />
          </label>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="submit"
              size="sm"
              variant="outline"
              disabled={controlsDisabled || !canRespond}
            >
              {pending ? gt("Verifying...") : gt("Verify and save")}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost-muted"
              disabled={controlsDisabled || !canCancel}
              onClick={() => void handleCancel()}
            >
              <T>Cancel</T>
            </Button>
          </div>
        </form>
      ) : null}
      {testFeedback ? (
        <p
          role={testFeedback.tone}
          className={
            testFeedback.tone === "alert"
              ? "py-2 text-xs text-destructive"
              : "py-2 text-xs text-muted-foreground"
          }
        >
          {testFeedback.text}
        </p>
      ) : null}
      {displayedError ? (
        <p role="alert" className="py-2 text-xs text-destructive">
          {displayedError}
        </p>
      ) : null}
    </SettingsRow>
  );
}

export function ProviderAuthenticationSection({
  environmentId,
  environmentLabel,
  instanceId,
  provider,
  readOnly,
  autoStart,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly instanceId: ProviderInstanceId;
  readonly provider: ServerProvider;
  readonly readOnly: boolean;
  readonly autoStart?: boolean | undefined;
}) {
  if (provider.driver === "openai") {
    return (
      <OpenAIAuthenticationSection
        key={`${environmentId}:${instanceId}`}
        environmentId={environmentId}
        environmentLabel={environmentLabel}
        instanceId={instanceId}
        provider={provider}
        readOnly={readOnly}
      />
    );
  }
  if (provider.driver === "gemini") {
    return (
      <GeminiAuthenticationSection
        key={`${environmentId}:${instanceId}`}
        environmentId={environmentId}
        environmentLabel={environmentLabel}
        instanceId={instanceId}
        provider={provider}
        readOnly={readOnly}
        autoStart={autoStart}
      />
    );
  }
  return (
    <StandardProviderAuthenticationSection
      environmentId={environmentId}
      environmentLabel={environmentLabel}
      instanceId={instanceId}
      provider={provider}
      readOnly={readOnly}
    />
  );
}

function StandardProviderAuthenticationSection({
  environmentId,
  environmentLabel,
  instanceId,
  provider,
  readOnly,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly instanceId: ProviderInstanceId;
  readonly provider: ServerProvider;
  readonly readOnly: boolean;
}) {
  const gt = useGT();
  const target = { environmentId, input: { instanceId } };
  const query = useEnvironmentQuery(serverEnvironment.providerAuthState(target), useMessages());
  const commands = { reportFailure: false, reportDefect: false };
  const start = useAtomCommand(serverEnvironment.startProviderAuth, commands);
  const respond = useAtomCommand(serverEnvironment.respondProviderAuth, commands);
  const complete = useAtomCommand(serverEnvironment.completeProviderAuth, commands);
  const cancel = useAtomCommand(serverEnvironment.cancelProviderAuth, commands);
  const logout = useAtomCommand(serverEnvironment.logoutProviderAuth, commands);
  const [methodId, setMethodId] = useState("");
  const [draft, setDraft] = useState({ id: "", values: {} as Record<string, string> });
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
  const terminalQueue = useRef<ProviderAuthRespondInput[]>([]);
  const terminalSending = useRef(false);
  const auth = query.data;
  const interaction = auth?.interaction;
  const active =
    auth?.phase === "starting" || auth?.phase === "waiting" || auth?.phase === "verifying";
  const signedIn =
    provider.auth.status === "authenticated" ||
    (provider.auth.status === "unknown" && auth?.phase === "succeeded");
  const isDiscovering =
    provider.driver === "acpRegistry" &&
    !active &&
    !signedIn &&
    !query.error &&
    auth?.methods === undefined;
  const needsExternalSetup =
    !active &&
    !signedIn &&
    (provider.setup?.canAuthenticate === false ||
      (provider.driver === "acpRegistry" && auth?.methods?.length === 0));
  const usesCredentials =
    provider.driver === "antigravity" &&
    (provider.auth.type === "gemini-api-key" || provider.auth.type === "agent-platform");
  const accountDescription = active
    ? auth?.phase === "starting"
      ? (auth.message ?? (usesCredentials ? gt("Connecting…") : gt("Starting sign-in…")))
      : auth?.phase === "verifying"
        ? usesCredentials
          ? gt("Checking credentials and loading models…")
          : gt("Checking your account…")
        : interaction?.type === "terminal"
          ? gt("Complete sign-in in the terminal below.")
          : interaction?.type === "credentials"
            ? gt("Enter your credentials below.")
            : gt("Finish signing in in your browser.")
    : signedIn
      ? gt("Signed in.")
      : isDiscovering
        ? gt("Discovering sign-in methods…")
        : needsExternalSetup
          ? gt("No in-app sign-in advertised. Follow the provider's docs to finish setup.")
          : usesCredentials
            ? gt("Connect on {environment} to load models.", { environment: environmentLabel })
            : gt("Sign in on {environment}.", { environment: environmentLabel });
  const statusMessage = auth?.phase === "failed" ? auth.message : null;
  const disabled = readOnly || pending || query.error !== null || isDiscovering;
  const draftId = `${auth?.flowId ?? ""}:${interaction?.id ?? ""}`;
  const values = draft.id === draftId ? draft.values : {};
  const url =
    interaction?.type === "browser" || interaction?.type === "deviceCode"
      ? interaction.url
      : auth?.authorizationUrl;

  async function run(command: () => Promise<AtomCommandResult<unknown, unknown>>) {
    if (pendingRef.current) return false;
    pendingRef.current = true;
    setPending(true);
    setError(null);
    let succeeded = false;
    try {
      const result = await command();
      if (result._tag === "Success") succeeded = true;
      else if (!isAtomCommandInterrupted(result)) {
        const failure = squashAtomCommandFailure(result);
        setError(
          failure instanceof Error
            ? (thrownErrorMessage(failure, m) ?? failure.message)
            : gt("Provider sign-in failed. Try again."),
        );
      }
    } catch {
      setError(gt("Provider sign-in failed. Try again."));
    }
    pendingRef.current = false;
    setPending(false);
    return succeeded;
  }

  async function send(response: ProviderAuthResponse) {
    if (!auth?.flowId || !interaction) return false;
    return run(() =>
      respond({
        environmentId,
        input: { instanceId, flowId: auth.flowId!, interactionId: interaction.id, response },
      }),
    );
  }

  async function openBrowser() {
    if (!url || readOnly) return;
    if (!isWebUrl(url)) {
      setError(gt("This sign-in link is not a web address, so it was not opened."));
      return;
    }
    const requiresConsent = interaction?.type === "browser" && interaction.requiresConsent;
    // Reserve tabs before awaiting consent; browsers block later opens.
    const pending = requiresConsent && !window.desktopBridge ? window.open("", "_blank") : null;
    if (pending) pending.opener = null;
    try {
      if (requiresConsent && !(await send({ type: "browser", action: "accept" }))) {
        pending?.close();
        return;
      }
      if (pending) pending.location.href = url;
      else await ensureLocalApi().shell.openExternal(url);
      setError(null);
    } catch {
      pending?.close();
      setError(gt("Could not open the sign-in page. Copy the link and open it in your browser."));
    }
  }

  function updateDraft(name: string, value: string) {
    setDraft({ id: draftId, values: { ...values, [name]: value } });
  }

  return (
    <SettingsRow
      title={gt("Account")}
      description={
        signedIn && !active && provider.auth.email?.trim() ? (
          <span>
            <T>
              Signed in as{" "}
              <RedactedSensitiveText
                key={provider.auth.email}
                value={provider.auth.email}
                ariaLabel={gt("Toggle account email visibility")}
                revealTooltip={gt("Click to reveal email")}
                hideTooltip={gt("Click to hide email")}
                className="max-w-full truncate"
              />
            </T>
          </span>
        ) : (
          <span role="status">{accountDescription}</span>
        )
      }
      status={
        statusMessage ? (
          <p role="status" className="[overflow-wrap:anywhere]">
            {statusMessage}
          </p>
        ) : undefined
      }
      control={
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          {!active && (auth?.methods?.length ?? 0) > 1 ? (
            <Select
              value={auth?.methods?.some((method) => method.id === methodId) ? methodId : ""}
              disabled={disabled}
              onValueChange={(value) => setMethodId(value ?? "")}
            >
              <SelectTrigger size="sm" aria-label={gt("Sign-in method")} className="w-44">
                <SelectValue>
                  {auth?.methods?.find((method) => method.id === methodId)?.name ??
                    gt("Provider default")}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value="">
                  <T>Provider default</T>
                </SelectItem>
                {auth?.methods?.map((method) => (
                  <SelectItem key={method.id} value={method.id}>
                    {method.name}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          ) : null}
          {url ? (
            <>
              <Button
                size="sm"
                variant="outline"
                disabled={disabled}
                onClick={() => void openBrowser()}
              >
                <T>Open browser</T>
              </Button>
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      aria-label={gt("Copy sign-in link")}
                      size="icon-sm"
                      variant="ghost-muted"
                      disabled={disabled}
                      onClick={() => {
                        // Copy during the click to retain clipboard activation; consent must still be
                        // recorded before use.
                        const copied = writeTextToClipboard(url, {
                          target: "Provider sign-in link",
                          unavailableMessage: msg(
                            "Clipboard API is unavailable while copying Provider sign-in link.",
                          ),
                          failureMessage: msg(
                            "Failed to copy Provider sign-in link to the clipboard.",
                          ),
                        });
                        void (async () => {
                          await copied;
                          if (interaction?.type === "browser" && interaction.requiresConsent)
                            await send({ type: "browser", action: "accept" });
                        })().catch(() => setError(gt("Could not copy the sign-in link.")));
                      }}
                    >
                      <CopyIcon />
                    </Button>
                  }
                />
                <TooltipPopup>
                  <T>Copy sign-in link</T>
                </TooltipPopup>
              </Tooltip>
            </>
          ) : null}
          <>
            {needsExternalSetup && provider.setup?.documentationUrl ? (
              <Button
                size="sm"
                variant="outline"
                render={
                  <a href={provider.setup.documentationUrl} target="_blank" rel="noreferrer" />
                }
              >
                <T>Open docs</T>
              </Button>
            ) : active && auth?.flowId ? (
              <Button
                size="sm"
                variant="ghost-muted"
                aria-label={gt("Cancel sign-in")}
                disabled={disabled}
                onClick={() =>
                  void run(() =>
                    cancel({ environmentId, input: { instanceId, flowId: auth.flowId! } }),
                  )
                }
              >
                <T>Cancel</T>
              </Button>
            ) : !active && !needsExternalSetup && provider.setup?.canAuthenticate !== false ? (
              <Button
                size="sm"
                variant="outline"
                disabled={disabled || !provider.enabled || !provider.installed || !auth}
                onClick={() =>
                  void run(() =>
                    start({
                      environmentId,
                      input: {
                        instanceId,
                        ...(methodId && auth?.methods?.some((method) => method.id === methodId)
                          ? { methodId }
                          : {}),
                      },
                    }),
                  )
                }
              >
                {signedIn
                  ? gt("Change account")
                  : auth?.phase === "failed" || auth?.phase === "cancelled"
                    ? usesCredentials
                      ? gt("Retry connection")
                      : gt("Retry sign-in")
                    : usesCredentials
                      ? gt("Connect")
                      : gt("Sign in")}
              </Button>
            ) : null}
            {!active && canLogoutProviderAccount(provider, signedIn) ? (
              <Button
                size="sm"
                variant="ghost"
                disabled={disabled || !auth}
                onClick={() => {
                  void ensureLocalApi()
                    .dialogs.confirm(
                      gt(
                        "Sign out of {provider} on {environment}? This stops running threads that share this sign-in. Thread history is kept.",
                        {
                          provider: provider.displayName ?? provider.driver,
                          environment: environmentLabel,
                        },
                      ),
                    )
                    .then((confirmed) => {
                      if (confirmed) void run(() => logout(target));
                    });
                }}
              >
                <T>Sign out</T>
              </Button>
            ) : null}
          </>
        </div>
      }
    >
      {interaction?.type === "terminal" ||
      interaction?.type === "credentials" ||
      interaction?.type === "deviceCode" ||
      (url && (interaction?.type === "browser" ? interaction.acceptsCallback : !interaction)) ||
      error ||
      query.error ? (
        <>
          {interaction?.type === "deviceCode" ? (
            <p className="py-2 text-sm text-muted-foreground">
              <T>
                Enter code{" "}
                <code className="select-all font-mono text-foreground">
                  <Var>{interaction.userCode}</Var>
                </code>{" "}
                in your browser.
              </T>
            </p>
          ) : null}
          {interaction?.type === "terminal" ? (
            <div className="py-2">
              <Suspense
                fallback={
                  <p className="text-xs text-muted-foreground">
                    <T>Loading sign-in terminal…</T>
                  </p>
                }
              >
                <ProviderAuthTerminal
                  key={`${auth?.flowId}:${interaction.id}`}
                  output={interaction.output}
                  outputOffset={interaction.outputOffset}
                  onResponse={(response) => {
                    if (readOnly || !auth?.flowId) return;
                    for (
                      let offset = 0;
                      offset < Math.max(1, response.data.length);
                      offset += 4_096
                    ) {
                      terminalQueue.current.push({
                        instanceId,
                        flowId: auth.flowId,
                        interactionId: interaction.id,
                        response: {
                          ...response,
                          data: response.data.slice(offset, offset + 4_096),
                        },
                      });
                    }
                    if (terminalSending.current) return;
                    terminalSending.current = true;
                    void (async () => {
                      while (terminalQueue.current.length > 0) {
                        const input = terminalQueue.current.shift()!;
                        const result = await respond({ environmentId, input });
                        if (result._tag !== "Success") {
                          terminalQueue.current = [];
                          if (!isAtomCommandInterrupted(result))
                            setError(gt("The provider sign-in terminal is no longer available."));
                          break;
                        }
                      }
                    })()
                      .catch(() => {
                        terminalQueue.current = [];
                        setError(gt("Could not send input to the provider sign-in terminal."));
                      })
                      .finally(() => {
                        terminalSending.current = false;
                      });
                  }}
                />
              </Suspense>
            </div>
          ) : null}
          {interaction?.type === "credentials" ? (
            <form
              className="grid gap-2 py-2 text-sm leading-normal"
              onSubmit={(event) => {
                event.preventDefault();
                void send({ type: "credentials", values }).then((sent) => {
                  if (sent) setDraft({ id: "", values: {} });
                });
              }}
            >
              {interaction.fields.map((field) => (
                <label key={field.name} className="grid gap-1">
                  {field.label}
                  <Input
                    size="sm"
                    type={field.secret ? "password" : "text"}
                    autoComplete="off"
                    value={values[field.name] ?? ""}
                    disabled={disabled}
                    maxLength={16_384}
                    onChange={(event) => updateDraft(field.name, event.target.value)}
                  />
                </label>
              ))}
              <Button
                type="submit"
                size="sm"
                variant="outline"
                className="w-fit"
                disabled={disabled}
              >
                <T>Connect</T>
              </Button>
            </form>
          ) : null}
          {url && (interaction?.type === "browser" ? interaction.acceptsCallback : !interaction) ? (
            <form
              className="grid gap-2 py-2 text-sm leading-normal"
              onSubmit={(event) => {
                event.preventDefault();
                if (!auth?.flowId || !values.callback?.trim()) return;
                void run(() =>
                  complete({
                    environmentId,
                    input: { instanceId, flowId: auth.flowId!, callbackUrl: values.callback! },
                  }),
                ).then((sent) => {
                  if (sent) setDraft({ id: "", values: {} });
                });
              }}
            >
              <label className="grid gap-1">
                <T>If the final localhost page does not load, paste its full URL here.</T>
                <Input
                  size="sm"
                  id={`provider-callback-${instanceId}`}
                  type="url"
                  autoComplete="off"
                  value={values.callback ?? ""}
                  disabled={disabled}
                  maxLength={16_384}
                  onChange={(event) => updateDraft("callback", event.target.value)}
                />
              </label>
              <Button
                type="submit"
                size="sm"
                variant="outline"
                className="w-fit"
                disabled={disabled || !values.callback?.trim()}
              >
                <T>Continue</T>
              </Button>
            </form>
          ) : null}
          {error || query.error ? (
            <p role="alert" className="py-2 text-xs text-destructive">
              {error ?? query.error}
            </p>
          ) : null}
        </>
      ) : null}
    </SettingsRow>
  );
}
