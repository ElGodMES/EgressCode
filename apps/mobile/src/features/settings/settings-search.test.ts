import { describe, expect, it } from "vite-plus/test";

import { buildSettingsIndexSections, type SettingsListRow } from "./settings-index";
import { filterSettingsSections } from "./settings-search";

const CONNECTIONS: readonly SettingsListRow[] = [
  { id: "account", label: "EC Account", icon: "person.crop.circle" },
  { id: "SettingsEnvironments", label: "Environments", icon: "desktopcomputer" },
  { id: "SettingsNotifications", label: "Notifications", icon: "bell.badge" },
];

function indexSections(overrides?: { noServerTargets?: boolean; showNavigationTabs?: boolean }) {
  return buildSettingsIndexSections({
    connections: CONNECTIONS,
    overflow: [{ id: "usage", label: "Usage", icon: undefined }],
    noServerTargets: false,
    showNavigationTabs: true,
    projectLabel: "Selected project",
    ...overrides,
  });
}

const BROWSE = [
  ["Connections", ["EC Account", "Environments", "Notifications"]],
  [null, ["Usage"]],
  ["Team & Workspace", ["Agent Teams", "Providers", "Projects", "Git & review", "Worktrees"]],
  ["Preferences", ["General", "Appearance", "Chat", "Navigation tabs", "Keyboard", "Voice"]],
  ["System", ["Maintenance", "Archive", "About"]],
];

function visible(query: string) {
  return filterSettingsSections(indexSections(), query).map((section) => [
    section.title ?? null,
    section.rows.map((row) => row.label),
  ]);
}

describe("filterSettingsSections", () => {
  it.each([
    { query: "", expected: BROWSE },
    { query: "   ", expected: BROWSE },
    { query: "appear", expected: [["Preferences", ["Appearance"]]] },
    { query: "KEYBOARD", expected: [["Preferences", ["Keyboard"]]] },
    { query: "dark mode", expected: [["Preferences", ["Appearance"]]] },
    { query: "microphone", expected: [["Preferences", ["Voice"]]] },
    { query: "agent credits", expected: [["Team & Workspace", ["Git & review"]]] },
    { query: "team & workspace", expected: [BROWSE[2]] },
    { query: "accounts", expected: [["Team & Workspace", ["Providers"]]] },
    {
      query: "usage",
      expected: [
        [null, ["Usage"]],
        ["Team & Workspace", ["Agent Teams", "Projects"]],
      ],
    },
    { query: "zzzz", expected: [] },
  ])("$query", ({ query, expected }) => {
    expect(visible(query)).toEqual(expected);
  });

  it("hides search-only rows and drops their empty sections while browsing", () => {
    const sections = [
      {
        title: "System",
        rows: [
          { id: "SettingsAbout", label: "About" },
          { id: "SettingsLabs", label: "Labs", searchOnly: true },
        ],
      },
      { rows: [{ id: "SettingsScheduledTasks", label: "Scheduled tasks", searchOnly: true }] },
      { rows: [] },
    ];
    const expected = [{ title: "System", rows: [{ id: "SettingsAbout", label: "About" }] }];
    expect(filterSettingsSections(sections, "")).toEqual(expected);
    expect(filterSettingsSections(sections, "   ")).toEqual(expected);
  });

  it.each([
    ["labs", "SettingsLabs"],
    ["beta", "SettingsLabs"],
    ["scheduled", "SettingsScheduledTasks"],
    ["cron", "SettingsScheduledTasks"],
    ["webhook", "SettingsScheduledTasks"],
    ["devin", "SettingsProviderAccounts"],
    ["antigravity", "SettingsProviderAccounts"],
    ["agent teams", "SettingsThreads"],
    ["teams", "SettingsThreads"],
    ["threads", "SettingsThreads"],
    ["git", "SettingsEnvironmentSourceControl"],
    ["review", "SettingsEnvironmentSourceControl"],
    ["source control", "SettingsEnvironmentSourceControl"],
    ["issues", "SettingsEnvironmentSourceControl"],
  ])("finds %s in the settings index", (query, id) => {
    const matches = filterSettingsSections(indexSections(), query).flatMap(
      (section) => section.rows,
    );
    expect(matches[0]).toMatchObject({ id, target: id });
  });

  it("only indexes linked environments for an enabled selection, while Labs stays findable", () => {
    const ids = (query: string, linkedEnvironmentsEnabled: boolean) =>
      filterSettingsSections(indexSections(), query, undefined, {
        linkedEnvironmentsEnabled,
      }).flatMap((section) => section.rows.map((row) => row.id));
    expect(ids("linked environments", false)).not.toContain("SettingsLabs");
    expect(ids("linked environments", true)).toContain("SettingsLabs");
    expect(ids("labs", false)).toContain("SettingsLabs");
  });

  it("keeps the project selection and leaves server-backed pages unavailable without a target", () => {
    const rows = filterSettingsSections(
      indexSections({ noServerTargets: true, showNavigationTabs: false }),
      "",
    ).flatMap((section) => section.rows);
    expect(rows.filter((row) => row.disabled).map((row) => row.id)).toEqual([
      "SettingsThreads",
      "SettingsProviderAccounts",
      "SettingsEnvironmentSourceControl",
      "SettingsWorktrees",
      "SettingsEnvironmentMaintenance",
    ]);
    expect(rows.find((row) => row.id === "SettingsProjectOverview")).toMatchObject({
      value: "Selected project",
    });
    expect(rows.some((row) => row.id === "SettingsNavigation")).toBe(false);
  });
});
