import { useAtomValue } from "@effect/atom-react";
import {
  geminiProviderStatusMessage,
  resolveGeminiProviderStatus,
  resolveGeminiRefreshStatus,
} from "@egresscode/client-runtime/openai-provider";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@egresscode/client-runtime/state/runtime";
import type { EnvironmentId, ProviderInstanceId, ServerProvider } from "@egresscode/contracts";
import { T, useGT, useMessages, Var } from "gt-react";
import { useRef, useState } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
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
  const gt = useGT();
  const messages = useMessages();
  const configuredInstance = useEnvironmentSettings(environmentId, (settings) => {
    const instances = settings.providerInstances;
    return instances && Object.hasOwn(instances, instanceId) ? instances[instanceId] : undefined;
  });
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
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
    reportDefect: false,
  });
  const canRefresh = useAtomValue(serverEnvironment.refreshProviders.permissionAtom(environmentId));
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
  const testSeqRef = useRef(0);
  const pendingTestRef = useRef<{ readonly id: number; readonly token: number } | null>(null);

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
    { environmentLabel, projectId, modelCount: resolvedStatus.verifiedModels.length },
    messages,
  );
  const verifiedModels = resolvedStatus.verifiedModels;
  const canTestAccess = !readOnly && canRefresh && resolvedStatus.enabled && !testing;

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
            projectId: updatedStatus.projectId,
            modelCount: updatedStatus.verifiedModels.length,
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
    <SettingsRow
      title={gt("Vertex AI access")}
      description={
        <span className="grid gap-1">
          <span>{statusMessage}</span>
          <span>
            <T>
              Uses fixed global Google Cloud Vertex AI and server-side Application Default
              Credentials (<code>gcloud auth application-default login</code> on{" "}
              <Var>{environmentLabel}</Var>). No credentials are entered in the browser.
            </T>
          </span>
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
  );
}
