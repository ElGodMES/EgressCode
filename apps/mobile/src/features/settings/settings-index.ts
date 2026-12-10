import type { ComponentProps } from "react";
import { msg } from "gt-react-native";

import { m, type MessageResolver } from "../../i18n/messages";
import type { SettingsRow } from "./components/SettingsRow";
import type { SettingsPageTarget } from "./components/settings-page-targets";
import type { SettingsSearchRow, SettingsSearchSection } from "./settings-search";

export type SettingsListRow = ComponentProps<typeof SettingsRow> & SettingsSearchRow;

export function buildSettingsIndexSections(
  options: {
    readonly connections: readonly SettingsListRow[];
    readonly overflow: readonly SettingsListRow[];
    readonly noServerTargets: boolean;
    readonly projectLabel: string | undefined;
    readonly showNavigationTabs: boolean;
  },
  resolve: MessageResolver = m,
): SettingsSearchSection<SettingsListRow>[] {
  const page = (
    target: SettingsPageTarget,
    icon: SettingsListRow["icon"],
    label: string,
    extra?: Pick<SettingsListRow, "disabled" | "searchOnly" | "value">,
  ): SettingsListRow => ({ id: target, icon, label, target, ...extra });
  const serverPage = (target: SettingsPageTarget, icon: SettingsListRow["icon"], label: string) =>
    page(target, icon, label, { disabled: options.noServerTargets });

  return [
    { title: resolve(msg("Connections")), rows: options.connections },
    { rows: options.overflow },
    {
      title: resolve(msg("Team & Workspace")),
      rows: [
        serverPage("SettingsThreads", "text.bubble", resolve(msg("Agent Teams"))),
        serverPage("SettingsProviderAccounts", "person.crop.circle", resolve(msg("Providers"))),
        page(
          "SettingsProjectOverview",
          "folder",
          resolve(msg("Projects")),
          options.projectLabel !== undefined ? { value: options.projectLabel } : undefined,
        ),
        serverPage(
          "SettingsEnvironmentSourceControl",
          "arrow.triangle.branch",
          resolve(msg("Git & review")),
        ),
        serverPage("SettingsWorktrees", "square.on.square", resolve(msg("Worktrees"))),
      ],
    },
    {
      title: resolve(msg("Preferences")),
      rows: [
        page("SettingsOrganization", "gearshape", resolve(msg("General"))),
        page("SettingsAppearance", "paintbrush", resolve(msg("Appearance"))),
        page("SettingsFollowUp", "bubble.left.and.bubble.right", resolve(msg("Chat"))),
        ...(options.showNavigationTabs
          ? [page("SettingsNavigation", "line.3.horizontal", resolve(msg("Navigation tabs")))]
          : []),
        page("SettingsKeyboard", "keyboard", resolve(msg("Keyboard"))),
        page("SettingsVoice", "mic", resolve(msg("Voice"))),
      ],
    },
    {
      title: resolve(msg("System")),
      rows: [
        serverPage(
          "SettingsEnvironmentMaintenance",
          "arrow.clockwise",
          resolve(msg("Maintenance")),
        ),
        page("SettingsArchive", "archivebox", resolve(msg("Archive"))),
        page("SettingsAbout", "info.circle", resolve(msg("About"))),
      ],
    },
    {
      rows: [
        page("SettingsLabs", "flask", resolve(msg("Labs")), { searchOnly: true }),
        page("SettingsScheduledTasks", "clock", resolve(msg("Scheduled tasks")), {
          searchOnly: true,
        }),
      ],
    },
  ];
}
