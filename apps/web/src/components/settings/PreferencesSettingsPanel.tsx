import { useGT } from "gt-react";

import { AppearanceSettingsPanel } from "./AppearanceSettingsPanel";
import { KeybindingsSettingsPanel } from "./KeybindingsSettings";
import { LabsSettingsPanel } from "./LabsSettingsPanel";
import { SettingsDisclosure } from "./SettingsDisclosure";
import { ServerSettingsSectionBoundary } from "./SettingsScopeNotice";
import { ChatSettingsPanel, GeneralSettingsPanel, ThreadsSettingsPanel } from "./SettingsPanels";
import { SettingsPageContainer } from "./settingsLayout";
import { SnapShotSettings } from "./SnapShotSettings";
import { VoiceSettingsPanel } from "./VoiceSettingsPanel";

export function PreferencesSettingsPanel() {
  const gt = useGT();

  return (
    <SettingsPageContainer>
      <GeneralSettingsPanel />
      <AppearanceSettingsPanel />
      <ChatSettingsPanel />
      <ServerSettingsSectionBoundary>
        <ThreadsSettingsPanel />
        <KeybindingsSettingsPanel />
      </ServerSettingsSectionBoundary>
      <SettingsDisclosure id="input-capture" title={gt("Input & capture")}>
        <VoiceSettingsPanel />
        <SnapShotSettings />
      </SettingsDisclosure>
      <SettingsDisclosure id="labs" title={gt("Experimental preferences")}>
        <LabsSettingsPanel />
      </SettingsDisclosure>
    </SettingsPageContainer>
  );
}
