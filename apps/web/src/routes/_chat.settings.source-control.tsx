import { createFileRoute } from "@tanstack/react-router";

import { SourceControlSettingsPanel } from "../components/settings/SourceControlSettings";

import { DiffsSettingsPanel } from "../components/settings/SettingsPanels";
import { ServerSettingsSectionBoundary } from "../components/settings/SettingsScopeNotice";
import { SettingsPageContainer } from "../components/settings/settingsLayout";

function GitReviewSettings() {
  return (
    <SettingsPageContainer>
      <ServerSettingsSectionBoundary>
        <SourceControlSettingsPanel />
      </ServerSettingsSectionBoundary>
      <DiffsSettingsPanel />
    </SettingsPageContainer>
  );
}

export const Route = createFileRoute("/_chat/settings/source-control")({
  component: GitReviewSettings,
});
