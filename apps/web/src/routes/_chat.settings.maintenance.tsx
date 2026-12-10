import { createFileRoute } from "@tanstack/react-router";

import { validateScheduledTasksSearch } from "../components/settings/scheduledTasksSettings.logic";
import { SystemSettingsPanel } from "../components/settings/SystemSettingsPanel";

export const Route = createFileRoute("/_chat/settings/maintenance")({
  validateSearch: validateScheduledTasksSearch,
  component: function SystemSettingsRoute() {
    return <SystemSettingsPanel {...Route.useSearch()} />;
  },
});
