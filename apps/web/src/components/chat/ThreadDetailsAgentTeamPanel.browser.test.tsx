import {
  DEFAULT_AGENT_ROLES,
  DEFAULT_UNIFIED_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type AgentRole,
  type AgentRoleAssignments,
} from "@egresscode/contracts";
import { createModelSelection } from "@egresscode/shared/model";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { ThreadDetailsAgentTeamPanel } from "./ThreadDetailsAgentTeamPanel";

const environmentId = EnvironmentId.make("env-1");
const projectId = ProjectId.make("proj-1");
const threadId = ThreadId.make("thread-1");
const codexInstanceId = ProviderInstanceId.make("codex-primary");

const state = vi.hoisted(() => ({
  agentRoles: null as ReadonlyArray<AgentRole> | null,
  agentRoleAssignments: null as AgentRoleAssignments | null,
  updateMetadata: vi.fn(),
}));

vi.mock(import("../../hooks/useSettings"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    useEnvironmentSettings: (<T = typeof DEFAULT_UNIFIED_SETTINGS,>(
      _envId: EnvironmentId,
      selector?: (settings: typeof DEFAULT_UNIFIED_SETTINGS) => T,
    ): T =>
      selector
        ? selector(DEFAULT_UNIFIED_SETTINGS)
        : (DEFAULT_UNIFIED_SETTINGS as unknown as T)) as typeof actual.useEnvironmentSettings,
  };
});

vi.mock(import("../../state/entities"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    useProject: () => null,
    useQuietThreadProjection: () =>
      ({
        projection: {
          thread: {
            id: threadId,
            projectId,
            agentRoles: state.agentRoles,
            agentRoleAssignments: state.agentRoleAssignments,
          },
        },
      }) as unknown as ReturnType<typeof actual.useQuietThreadProjection>,
  };
});

vi.mock(import("../../state/environments"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentProviders: () =>
    new Map([
      [
        environmentId,
        [
          {
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            displayName: "Codex",
            enabled: true,
            installed: true,
            version: null,
            status: "ready" as const,
            auth: { status: "authenticated" as const },
            checkedAt: "2026-04-01T00:00:00.000Z",
            models: [{ slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: {} }],
            slashCommands: [],
            skills: [],
          },
        ],
      ],
    ]),
}));

vi.mock(import("../../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentScope: () => true,
}));

vi.mock(import("../../state/use-orchestration-command"), () => ({
  useOrchestrationCommand: () => state.updateMetadata,
}));

it("inherits environment defaults until overridden and resets thread overrides back to null", async () => {
  state.agentRoles = null;
  state.agentRoleAssignments = null;
  state.updateMetadata.mockReset().mockResolvedValue({ _tag: "Success", value: undefined });

  await using screen = await render(
    <ThreadDetailsAgentTeamPanel environmentId={environmentId} threadId={threadId} />,
  );

  await expect
    .element(page.getByText("Using the environment's agent team defaults."))
    .toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Use environment defaults" }))
    .not.toBeInTheDocument();

  state.agentRoles = DEFAULT_AGENT_ROLES.map((role) =>
    role.id === "coder"
      ? {
          ...role,
          fallbackModelSelection: createModelSelection(codexInstanceId, "gpt-5.4"),
        }
      : role,
  );
  await screen.rerender(
    <ThreadDetailsAgentTeamPanel environmentId={environmentId} threadId={threadId} />,
  );

  await expect.element(page.getByText("This thread has its own agent team.")).toBeVisible();
  const resetButton = page.getByRole("button", { name: "Use environment defaults" });
  await expect.element(resetButton).toBeVisible();
  await resetButton.click();

  expect(state.updateMetadata).toHaveBeenCalledWith({
    environmentId,
    input: {
      threadId,
      agentRoles: null,
      agentRoleAssignments: null,
      agentTeams: null,
    },
  });
});
