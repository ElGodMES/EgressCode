import { ProjectDefaultsSettings } from "./ProjectDefaultsSettings";
import { SettingsPageContainer } from "./settingsLayout";
import { TeamExecutionBudgets } from "./UsageProviderSettings";

export function TeamsSettingsPanel() {
  return (
    <SettingsPageContainer>
      <ProjectDefaultsSettings category="teams" />
      <TeamExecutionBudgets />
    </SettingsPageContainer>
  );
}
