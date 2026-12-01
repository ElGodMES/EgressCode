import { scopeProjectRef } from "@egresscode/client-runtime/environment";
import { resolveProjectSettings } from "@egresscode/shared/projectSettings";
import { thrownErrorMessage } from "@egresscode/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@egresscode/client-runtime/state/runtime";
import {
  type AgentRole,
  type AgentRoleAssignments,
  type AgentTeam,
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ProviderInstanceId,
  type ThreadId,
} from "@egresscode/contracts";
import { T, useGT, useMessages } from "gt-react";
import { RotateCcwIcon } from "lucide-react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { useProject, useQuietThreadProjection } from "../../state/entities";
import { useEnvironmentProviders } from "../../state/environments";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { AgentTeamEditor } from "../settings/AgentTeamSettings";
import { Button } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { ThreadDetailsSection } from "./ThreadDetailsSection";

const EMPTY_PROVIDERS: never[] = [];

/** The thread's own agent team. Empty fields inherit the environment's defaults. */
export function ThreadDetailsAgentTeamPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const m = useMessages();
  const threadRef = { environmentId: props.environmentId, threadId: props.threadId };
  const thread = useQuietThreadProjection(threadRef)?.projection.thread ?? null;
  const settings = useEnvironmentSettings(props.environmentId);
  const project = useProject(
    thread ? scopeProjectRef(props.environmentId, thread.projectId) : null,
  );
  const projectSettings = resolveProjectSettings(
    settings,
    thread?.projectId ?? null,
    project ?? undefined,
  ).settings;
  const providersByEnvironment = useEnvironmentProviders();
  const providers = providersByEnvironment.get(props.environmentId) ?? EMPTY_PROVIDERS;
  const entries = providerInstanceEntriesFor(providers, settings, thread?.projectId ?? null);
  const canOperate = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  const updateThreadMetadata = useOrchestrationCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });

  if (thread === null) return null;

  const overridden =
    thread.agentRoles != null || thread.agentRoleAssignments != null || thread.agentTeams != null;
  const roles = thread.agentRoles ?? projectSettings.agentRoles;
  const teams = thread.agentTeams ?? projectSettings.agentTeams;

  const reportFailure = (error: unknown) => {
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: gt("Could not update the agent team"),
        description: thrownErrorMessage(error, m) ?? String(error),
      }),
    );
  };

  const update = async (patch: {
    readonly agentRoles?: ReadonlyArray<AgentRole> | null;
    readonly agentRoleAssignments?: AgentRoleAssignments | null;
    readonly agentTeams?: ReadonlyArray<AgentTeam> | null;
  }) => {
    if (!canOperate) return;
    const result = await updateThreadMetadata({
      environmentId: props.environmentId,
      input: {
        threadId: props.threadId,
        ...(patch.agentRoles === undefined
          ? {}
          : { agentRoles: patch.agentRoles === null ? null : [...patch.agentRoles] }),
        ...(patch.agentRoleAssignments === undefined
          ? {}
          : { agentRoleAssignments: patch.agentRoleAssignments }),
        ...(patch.agentTeams === undefined
          ? {}
          : { agentTeams: patch.agentTeams === null ? null : [...patch.agentTeams] }),
      },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      reportFailure(squashAtomCommandFailure(result));
    }
  };

  const modelDisabledReason = (instanceId: ProviderInstanceId, _model: string) => {
    const entry = entries.find((candidate) => candidate.instanceId === instanceId);
    return entry === undefined || !entry.enabled || !entry.isAvailable
      ? gt("This model is unavailable on this environment.")
      : null;
  };

  return (
    <ThreadDetailsSection
      headingId="thread-details-agent-team-heading"
      title={gt("Agent team")}
      data-thread-agent-team-panel
      actions={
        overridden ? (
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={gt("Use environment defaults")}
            disabled={!canOperate}
            onClick={() =>
              void update({ agentRoles: null, agentRoleAssignments: null, agentTeams: null })
            }
          >
            <RotateCcwIcon className="size-3.5" />
          </Button>
        ) : null
      }
    >
      <div className="px-2.5">
        {overridden ? (
          <p className="text-xs text-muted-foreground">
            <T>This thread has its own agent team.</T>
          </p>
        ) : (
          <p className="text-xs text-muted-foreground">
            <T>Using the environment's agent team defaults.</T>
          </p>
        )}
        <AgentTeamEditor
          entries={entries}
          providers={providers}
          settings={settings}
          environmentId={props.environmentId}
          scopeKey={props.threadId}
          roles={roles}
          teams={teams}
          mixed={false}
          modelDisabledReason={modelDisabledReason}
          update={(patch) => void update(patch)}
        />
      </div>
    </ThreadDetailsSection>
  );
}
