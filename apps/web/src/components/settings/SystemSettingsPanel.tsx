import { useEnvironments } from "../../state/environments";
import { usePeerLinkHosts } from "../../state/peerLinks";
import { ArchivedThreadsPanel } from "./ArchivedThreadsPanel";
import { ConnectionsSettings } from "./ConnectionsSettings";
import { RemoteAccessSettings } from "./LabsSettingsPanel";
import { ScheduledTasksSettings, useHasScheduledTasks } from "./ScheduledTasksSettings";
import { AboutSettingsPanel, MaintenanceSettingsPanel } from "./SettingsPanels";

import { ServerSettingsSectionBoundary } from "./SettingsScopeNotice";
import { SettingsPageContainer } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useArchivedThreadSnapshots } from "../../lib/archivedThreadsState";

export function SystemSettingsPanel(target: Parameters<typeof ScheduledTasksSettings>[0]) {
  const { scope, connectedEnvironments } = useSettingsScope();
  if (
    scope.kind === "unavailable" ||
    (scope.kind !== "all" && connectedEnvironments.length === 0)
  ) {
    return (
      <SettingsPageContainer>
        <ServerSettingsSectionBoundary>{null}</ServerSettingsSectionBoundary>
        <AboutSettingsPanel />
      </SettingsPageContainer>
    );
  }
  return <AvailableSystemSettings {...target} />;
}

function AvailableSystemSettings(target: Parameters<typeof ScheduledTasksSettings>[0]) {
  const { scope } = useSettingsScope();
  const { snapshots } = useArchivedThreadSnapshots(scope.environmentIds);
  const hasArchivedThreads = snapshots.some(({ environmentId, snapshot }) =>
    snapshot.threads.some(
      (thread) =>
        (scope.kind !== "project" && scope.kind !== "checkout") ||
        scope.members.some(
          (member) => member.environmentId === environmentId && member.id === thread.projectId,
        ),
    ),
  );
  const { environments } = useEnvironments();
  const peerHosts = usePeerLinkHosts();
  const hasTasks = useHasScheduledTasks();
  return (
    <ConnectionsSettings
      view="access"
      system={{
        maintenance: (
          <>
            <MaintenanceSettingsPanel />
            <AboutSettingsPanel />
          </>
        ),
        advanced: (
          <>
            <ScheduledTasksSettings {...target} />
            <ArchivedThreadsPanel />
            <ConnectionsSettings view="environments" />
            <RemoteAccessSettings />
          </>
        ),
        advancedActive:
          hasTasks ||
          hasArchivedThreads ||
          target.taskId !== undefined ||
          environments.length > 1 ||
          peerHosts.length > 0,
      }}
    />
  );
}
