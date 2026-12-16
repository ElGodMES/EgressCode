import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@egresscode/client-runtime/errors";
import {
  extractGeminiAdcLoginGuidance,
  extractGeminiAuthMode,
  formatGeminiInstallStatus,
  geminiProviderStatusMessage,
  resolveGeminiProviderStatus,
  resolveGeminiRefreshStatus,
} from "@egresscode/client-runtime/openai-provider";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@egresscode/client-runtime/state/runtime";
import type {
  EnvironmentId,
  ProviderInstanceConfig,
  ProviderInstanceId,
  ServerProvider,
} from "@egresscode/contracts";
import { T, useGT, useMessages, Var } from "gt-react";
import { Trash2Icon } from "lucide-react";
import { useRef, useState } from "react";

import { m } from "~/i18n/messages";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { ensureLocalApi } from "../../localApi";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ProviderAuthenticationSection } from "./ProviderAuthenticationSection";
import { SettingsRow } from "./settingsLayout";

export interface GeminiSetupSectionProps {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly instanceId: ProviderInstanceId;
  readonly provider: ServerProvider;
  readonly readOnly: boolean;
  readonly onClearProjectId?: (() => void) | undefined;
}

export function GeminiSetupSection({
  environmentId,
  environmentLabel,
  instanceId,
  provider,
  readOnly,
  onClearProjectId,
}: GeminiSetupSectionProps) {
  const configuredInstance = useEnvironmentSettings(environmentId, (settings) => {
    const instances = settings.providerInstances;
    return instances && Object.hasOwn(instances, instanceId) ? instances[instanceId] : undefined;
  });
  const authMode =
    configuredInstance !== undefined
      ? extractGeminiAuthMode(configuredInstance.config)
      : provider.auth.type === "api-key" || provider.setup?.canAuthenticate === true
        ? "api-key"
        : "adc";

  if (authMode === "api-key") {
    return (
      <ProviderAuthenticationSection
        key={`${environmentId}:${instanceId}:api-key`}
        environmentId={environmentId}
        environmentLabel={environmentLabel}
        instanceId={instanceId}
        provider={provider}
        readOnly={readOnly}
      />
    );
  }

  return (
    <GeminiAdcSetupSection
      key={`${environmentId}:${instanceId}:adc`}
      environmentId={environmentId}
      environmentLabel={environmentLabel}
      instanceId={instanceId}
      provider={provider}
      configuredInstance={configuredInstance}
      readOnly={readOnly}
      onClearProjectId={onClearProjectId}
    />
  );
}

function GeminiAdcSetupSection({
  environmentId,
  environmentLabel,
  instanceId,
  provider,
  configuredInstance,
  readOnly,
  onClearProjectId,
}: GeminiSetupSectionProps & {
  readonly configuredInstance: ProviderInstanceConfig | undefined;
}) {
  const gt = useGT();
  const messages = useMessages();
  const target = { environmentId, input: { instanceId } };
  const installQuery = useEnvironmentQuery(
    serverEnvironment.providerInstallState(target),
    messages,
  );
  const installation = installQuery.data;
  const loginGuidance = extractGeminiAdcLoginGuidance(installation);

  const resolvedStatus = resolveGeminiProviderStatus({
    provider,
    expectedInstanceId: instanceId,
    configuredInstance: configuredInstance ?? null,
  });
  const projectId = resolvedStatus.projectId;
  const verificationScopeKey = JSON.stringify([
    environmentId,
    instanceId,
    configuredInstance?.driver ?? "",
    resolvedStatus.authMode,
    projectId,
    resolvedStatus.enabled,
    provider.driver,
    provider.instanceId,
    provider.enabled,
  ]);
  const [scope, setScope] = useState({ key: verificationScopeKey, token: 0 });
  let activeScope = scope;
  if (scope.key !== verificationScopeKey) {
    activeScope = { key: verificationScopeKey, token: scope.token + 1 };
    setScope(activeScope);
  }

  const commandOptions = { reportFailure: false, reportDefect: false };
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, commandOptions);
  const startInstall = useAtomCommand(serverEnvironment.startProviderInstall, commandOptions);
  const cancelInstall = useAtomCommand(serverEnvironment.cancelProviderInstall, commandOptions);
  const removeInstall = useAtomCommand(
    serverEnvironment.removeProviderInstallation,
    commandOptions,
  );

  const canRefresh = useAtomValue(serverEnvironment.refreshProviders.permissionAtom(environmentId));
  const canStartInstall = useAtomValue(
    serverEnvironment.startProviderInstall.permissionAtom(environmentId),
  );
  const canCancelInstall = useAtomValue(
    serverEnvironment.cancelProviderInstall.permissionAtom(environmentId),
  );
  const canRemoveInstall = useAtomValue(
    serverEnvironment.removeProviderInstallation.permissionAtom(environmentId),
  );

  const [pendingTest, setPendingTest] = useState<{
    readonly id: number;
    readonly token: number;
  } | null>(null);
  const [feedbackState, setFeedbackState] = useState<{
    readonly token: number;
    readonly tone: "status" | "alert";
    readonly text: string;
    readonly providerAtPublish: ServerProvider;
  } | null>(null);
  const [installPendingLabel, setInstallPendingLabel] = useState<string | null>(null);
  const [installError, setInstallError] = useState<string | null>(null);
  const testSeqRef = useRef(0);
  const pendingTestRef = useRef<{ readonly id: number; readonly token: number } | null>(null);
  const installPendingRef = useRef(false);

  const testing = pendingTest !== null && pendingTest.token === activeScope.token;
  const feedback =
    feedbackState !== null &&
    feedbackState.token === activeScope.token &&
    (feedbackState.providerAtPublish === provider ||
      (feedbackState.tone === "status" ? resolvedStatus.isVerified : !resolvedStatus.isVerified))
      ? feedbackState
      : null;

  const statusKind = resolvedStatus.kind;
  const statusMessage = geminiProviderStatusMessage(
    statusKind,
    {
      environmentLabel,
      authMode: "adc",
      projectId,
      modelCount: resolvedStatus.verifiedModels.length,
      loginGuidance,
    },
    messages,
  );
  const verifiedModels = resolvedStatus.verifiedModels;
  const canTestAccess = !readOnly && canRefresh && resolvedStatus.enabled && !testing;

  const installActive =
    installation?.phase === "downloading" ||
    installation?.phase === "extracting" ||
    installation?.phase === "verifying";
  const installStatusText = formatGeminiInstallStatus(installation, environmentLabel, messages);
  const installActionsDisabled =
    readOnly || installPendingLabel !== null || installQuery.error !== null;

  async function runInstallCommand<A, E>(
    label: string,
    request: () => Promise<AtomCommandResult<A, E>>,
  ): Promise<boolean> {
    if (installPendingRef.current) return false;
    installPendingRef.current = true;
    setInstallPendingLabel(label);
    setInstallError(null);
    const settled = await settlePromise(request);
    installPendingRef.current = false;
    setInstallPendingLabel(null);
    if (settled._tag === "Failure") {
      setInstallError(gt("Google Cloud CLI setup failed. Try again."));
      return false;
    }
    const result = settled.value;
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const failure = squashAtomCommandFailure(result);
        setInstallError(
          failure instanceof Error
            ? (thrownErrorMessage(failure, m) ?? failure.message)
            : gt("Google Cloud CLI setup failed."),
        );
      }
      return false;
    }
    return true;
  }

  async function handleRemoveCli() {
    if (installActionsDisabled || !canRemoveInstall || !installation?.canRemove || installActive) {
      return;
    }
    const confirmed = await ensureLocalApi().dialogs.confirm(
      gt(
        "Remove the managed Google Cloud CLI from {environment}? Existing Google Cloud sign-in credentials and thread history are kept.",
        { environment: environmentLabel },
      ),
    );
    if (!confirmed) return;
    await runInstallCommand(gt("Removing Google Cloud CLI"), () => removeInstall(target));
  }

  async function handleTestAccess() {
    if (!canTestAccess || pendingTestRef.current?.token === activeScope.token) return;
    const requestToken = activeScope.token;
    const requestId = testSeqRef.current + 1;
    testSeqRef.current = requestId;
    const pendingEntry = { id: requestId, token: requestToken };
    pendingTestRef.current = pendingEntry;
    setPendingTest(pendingEntry);
    setFeedbackState(null);
    const publishFeedback = (tone: "status" | "alert", text: string) => {
      setFeedbackState((current) =>
        testSeqRef.current === requestId
          ? { token: requestToken, tone, text, providerAtPublish: provider }
          : current,
      );
    };
    try {
      const result = await refreshProviders({ environmentId, input: { instanceId } });
      if (testSeqRef.current !== requestId) return;
      if (result._tag !== "Success") {
        if (!isAtomCommandInterrupted(result)) {
          const failure = squashAtomCommandFailure(result);
          const detail = failure instanceof Error ? failure.message : "";
          publishFeedback(
            "alert",
            detail
              ? gt("Could not verify Vertex AI access: {detail}", { detail })
              : gt("Could not verify Vertex AI access on {environment}.", {
                  environment: environmentLabel,
                }),
          );
        }
        return;
      }
      const updated = result.value.providers.find((entry) => entry.instanceId === instanceId);
      const updatedStatus = resolveGeminiRefreshStatus({
        provider: updated,
        expectedInstanceId: instanceId,
        configuredInstance: configuredInstance ?? null,
      });
      publishFeedback(
        updatedStatus.kind === "ready" ? "status" : "alert",
        geminiProviderStatusMessage(
          updatedStatus.kind,
          {
            environmentLabel,
            authMode: "adc",
            projectId: updatedStatus.projectId,
            modelCount: updatedStatus.verifiedModels.length,
            loginGuidance,
          },
          messages,
        ),
      );
    } catch {
      publishFeedback(
        "alert",
        gt("Could not verify Vertex AI access on {environment}.", {
          environment: environmentLabel,
        }),
      );
    } finally {
      if (pendingTestRef.current?.id === requestId) {
        pendingTestRef.current = null;
      }
      setPendingTest((current) => (current?.id === requestId ? null : current));
    }
  }

  return (
    <div className="divide-y divide-border/50">
      <SettingsRow
        title={gt("Vertex AI access")}
        description={
          <span className="grid gap-1">
            <span>{statusMessage}</span>
            <span>
              {loginGuidance ? (
                <T>
                  Uses fixed global Google Cloud Vertex AI and server-side Application Default
                  Credentials on <Var>{environmentLabel}</Var>. No credentials are entered in the
                  browser.
                </T>
              ) : (
                <T>
                  Uses fixed global Google Cloud Vertex AI and server-side Application Default
                  Credentials (<code>gcloud auth application-default login</code> on{" "}
                  <Var>{environmentLabel}</Var>). No credentials are entered in the browser.
                </T>
              )}
            </span>
            {loginGuidance ? (
              <span className="font-mono text-xs text-foreground [overflow-wrap:anywhere]">
                {loginGuidance}
              </span>
            ) : null}
            {verifiedModels.length > 0 ? (
              <span>{gt("Verified models: {models}", { models: verifiedModels.join(", ") })}</span>
            ) : null}
          </span>
        }
        control={
          <div className="flex flex-wrap items-center justify-end gap-2">
            {projectId && onClearProjectId && !readOnly ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={testing}
                onClick={() => {
                  testSeqRef.current += 1;
                  pendingTestRef.current = null;
                  setPendingTest(null);
                  setFeedbackState(null);
                  onClearProjectId();
                }}
              >
                <T>Clear project</T>
              </Button>
            ) : null}
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={!canTestAccess}
              onClick={() => void handleTestAccess()}
            >
              {testing ? gt("Testing...") : gt("Test access")}
            </Button>
          </div>
        }
      >
        {feedback ? (
          <p
            role={feedback.tone}
            className={
              feedback.tone === "alert"
                ? "py-2 text-xs text-destructive"
                : "py-2 text-xs text-muted-foreground"
            }
          >
            {feedback.text}
          </p>
        ) : null}
      </SettingsRow>

      <SettingsRow
        title={gt("Google Cloud CLI")}
        description={
          <span className="grid gap-1">
            <span className="tabular-nums">{installStatusText}</span>
            <span>
              <T>
                Automatically ensured on <Var>{environmentLabel}</Var> when Google Cloud ADC is
                enabled.
              </T>
            </span>
          </span>
        }
        control={
          <div className="flex w-full min-w-0 flex-col gap-2 @min-[32rem]/settings-row:w-56 @min-[32rem]/settings-row:items-end">
            {installation?.phase === "downloading" &&
            installation.totalBytes !== null &&
            installation.totalBytes > 0 ? (
              <progress
                aria-label={gt("Google Cloud CLI download")}
                className="block h-1 w-full appearance-none overflow-hidden rounded-full bg-muted forced-colors:border [&::-moz-progress-bar]:rounded-full [&::-moz-progress-bar]:bg-primary forced-colors:[&::-moz-progress-bar]:bg-[Highlight] [&::-webkit-progress-bar]:rounded-full [&::-webkit-progress-bar]:bg-muted [&::-webkit-progress-value]:rounded-full [&::-webkit-progress-value]:bg-primary forced-colors:[&::-webkit-progress-value]:bg-[Highlight]"
                value={installation.downloadedBytes}
                max={installation.totalBytes}
              />
            ) : null}
            <div className="flex flex-wrap items-center justify-end gap-1.5">
              {installActive && installation?.operationId ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={installActionsDisabled || !canCancelInstall}
                  onClick={() => {
                    const operationId = installation.operationId;
                    if (!operationId) return;
                    void runInstallCommand(gt("Cancelling installation"), () =>
                      cancelInstall({ environmentId, input: { instanceId, operationId } }),
                    );
                  }}
                >
                  <T>Cancel installation</T>
                </Button>
              ) : !readOnly && canStartInstall ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={installActionsDisabled || !resolvedStatus.enabled}
                  onClick={() =>
                    void runInstallCommand(gt("Starting Google Cloud CLI installation"), () =>
                      startInstall(target),
                    )
                  }
                >
                  {installation?.phase === "failed" || installation?.phase === "cancelled"
                    ? gt("Retry installation")
                    : installation?.installedVersion
                      ? gt("Check CLI")
                      : gt("Install Google Cloud CLI")}
                </Button>
              ) : null}
              {installation?.canRemove && !installActive && !readOnly && canRemoveInstall ? (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        type="button"
                        size="icon-sm"
                        variant="ghost"
                        aria-label={gt("Remove managed Google Cloud CLI")}
                        disabled={installActionsDisabled}
                        onClick={() => void handleRemoveCli()}
                      />
                    }
                  >
                    <Trash2Icon className="size-3.5" />
                  </TooltipTrigger>
                  <TooltipPopup>
                    <T>Remove managed Google Cloud CLI</T>
                  </TooltipPopup>
                </Tooltip>
              ) : null}
            </div>
          </div>
        }
      >
        {installError || installQuery.error ? (
          <div className="grid gap-2 py-2">
            <p role="alert" className="text-xs text-destructive [overflow-wrap:anywhere]">
              {installError ?? installQuery.error}
            </p>
            {installQuery.error ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="w-fit"
                onClick={() => installQuery.refresh()}
              >
                <T>Retry setup status</T>
              </Button>
            ) : null}
          </div>
        ) : null}
      </SettingsRow>
    </div>
  );
}
