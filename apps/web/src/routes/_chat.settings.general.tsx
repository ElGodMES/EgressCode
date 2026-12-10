import { createFileRoute } from "@tanstack/react-router";

import { PreferencesSettingsPanel } from "../components/settings/PreferencesSettingsPanel";

function SettingsGeneralRoute() {
  return <PreferencesSettingsPanel />;
}

export const Route = createFileRoute("/_chat/settings/general")({
  component: SettingsGeneralRoute,
});
