import { expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@egresscode/contracts";
import { teamSelectionAvailable } from "./teamLeadSelection.ts";

it("checks project enablement and the selected workspace's model options", () => {
  const projectId = ProjectId.make("project:team");
  const instanceId = ProviderInstanceId.make("codex");
  const selection = {
    instanceId,
    model: "project-model",
    options: [{ id: "effort", value: "high" }],
  };
  const provider: ServerProvider = {
    instanceId,
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    status: "ready",
    version: null,
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    workspaceSnapshots: [
      {
        cwd: "/project",
        checkedAt: "2026-01-01T00:00:00.000Z",
        slashCommands: [],
        skills: [],
        models: [
          {
            slug: selection.model,
            name: selection.model,
            isCustom: false,
            capabilities: {
              optionDescriptors: [
                {
                  id: "effort",
                  type: "select",
                  label: "Effort",
                  options: [{ id: "high", label: "High" }],
                },
              ],
            },
          },
        ],
      },
    ],
  };
  const catalog = {
    projectId,
    providers: [provider],
    adapters: [instanceId],
    settings: DEFAULT_SERVER_SETTINGS,
    managedPolicy: undefined,
    cwd: "/project",
  };
  expect(teamSelectionAvailable(selection, catalog)).toBe(true);
  expect(
    teamSelectionAvailable(
      { ...selection, options: [{ id: "effort", value: "removed" }] },
      catalog,
    ),
  ).toBe(false);
  expect(teamSelectionAvailable(selection, { ...catalog, cwd: "/elsewhere" })).toBe(false);
  expect(
    teamSelectionAvailable(selection, {
      ...catalog,
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        projectSettingsOverrides: {
          [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
        },
      },
    }),
  ).toBe(false);
});
