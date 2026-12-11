import { ArchivedThreadsPanel } from "./ArchivedThreadsPanel";
import { ConnectionsSettings } from "./ConnectionsSettings";
import { RemoteAccessSettings } from "./LabsSettingsPanel";
import { ScheduledTasksSettings } from "./ScheduledTasksSettings";
import { AboutSettingsPanel, MaintenanceSettingsPanel } from "./SettingsPanels";

import { ServerSettingsSectionBoundary } from "./SettingsScopeNotice";
import { SettingsPageContainer } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";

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
        advancedActive: target.taskId !== undefined,
      }}
    />
  );
}
