import {
  DEFAULT_AGENT_ROLES,
  DEFAULT_UNIFIED_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type AgentRole,
  type AgentRoleAssignments,
  type ServerProvider,
  type UnifiedSettings,
} from "@egresscode/contracts";
import { createModelSelection } from "@egresscode/shared/model";
import { useState, type ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { render } from "../../../test/render";
import { AgentTeamSettings } from "./AgentTeamSettings";

const claudeInstanceId = ProviderInstanceId.make("claude-primary");
const codexInstanceId = ProviderInstanceId.make("codex-primary");

const providers: ReadonlyArray<ServerProvider> = [
  {
    instanceId: claudeInstanceId,
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: "Claude",
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-04-01T00:00:00.000Z",
    models: [
      {
        slug: "claude-sonnet-4-6",
        name: "Sonnet 4.6",
        isCustom: false,
        capabilities: {
          optionDescriptors: [
            {
              id: "effort",
              label: "Effort",
              type: "select",
              options: [
                { id: "low", label: "Low" },
                { id: "high", label: "High" },
              ],
            },
          ],
        },
      },
    ],
    slashCommands: [],
    skills: [],
  },
  {
    instanceId: codexInstanceId,
    driver: ProviderDriverKind.make("codex"),
    displayName: "Codex",
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-04-01T00:00:00.000Z",
    models: [
      {
        slug: "gpt-5.4",
        name: "GPT-5.4",
        isCustom: false,
        capabilities: {
          optionDescriptors: [
            {
              id: "reasoningEffort",
              label: "Reasoning effort",
              type: "select",
              options: [
                { id: "low", label: "Low" },
                { id: "high", label: "High" },
              ],
            },
          ],
        },
      },
    ],
    slashCommands: [],
    skills: [],
  },
];

const entries = deriveProviderInstanceEntries(providers);

const state = vi.hoisted(() => ({
  onPatch: vi.fn(),
}));

vi.mock(import("./useScopedSettings"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    useUpdateScopedSettings: (() => (patch: Partial<UnifiedSettings>) => {
      state.onPatch(patch);
    }) as unknown as typeof actual.useUpdateScopedSettings,
  };
});

vi.mock(import("./settingsLayout"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    SettingsRow: ({
      description,
      resetAction,
      children,
    }: {
      description?: ReactNode;
      resetAction?: ReactNode;
      children?: ReactNode;
    }) => (
      <div>
        <div>{description}</div>
        <div>{resetAction}</div>
        {children}
      </div>
    ),
  };
});

function narrowContainer() {
  const container = document.createElement("div");
  container.style.width = "300px";
  document.body.append(container);
  return {
    container,
    [Symbol.dispose]: () => container.remove(),
  };
}

function ControlledAgentTeamSettings(props: {
  readonly initialRoles?: ReadonlyArray<AgentRole>;
  readonly initialAssignments?: AgentRoleAssignments;
}) {
  const [settings, setSettings] = useState<UnifiedSettings>(() => ({
    ...DEFAULT_UNIFIED_SETTINGS,
    agentRoles: props.initialRoles ?? [...DEFAULT_AGENT_ROLES],
    agentRoleAssignments: props.initialAssignments ?? {},
  }));
  state.onPatch.mockImplementation((patch: Partial<UnifiedSettings>) => {
    setSettings((prev) => ({
      ...prev,
      ...(patch.agentRoles !== undefined ? { agentRoles: patch.agentRoles } : {}),
      ...(patch.agentRoleAssignments !== undefined
        ? { agentRoleAssignments: patch.agentRoleAssignments }
        : {}),
    }));
  });
  return (
    <AgentTeamSettings
      entries={entries}
      providers={providers}
      settings={settings}
      environmentId={null}
      scopeKey="test-scope"
      mixed={false}
      modelDisabledReason={() => null}
    />
  );
}

it("wraps cleanly at 300px, sanitizes fallback options, isolates primary/fallback clears, and resets team defaults", async () => {
  state.onPatch.mockReset();
  using mount = narrowContainer();

  const coderRole = DEFAULT_AGENT_ROLES.find((role) => role.id === "coder")!;
  const initialRoles: ReadonlyArray<AgentRole> = DEFAULT_AGENT_ROLES.map((role) =>
    role.id === "coder"
      ? {
          ...coderRole,
          fallbackModelSelection: createModelSelection(claudeInstanceId, "claude-sonnet-4-6", [
            { id: "effort", value: "high" },
          ]),
        }
      : role,
  );
  const initialAssignments: AgentRoleAssignments = {
    coder: createModelSelection(claudeInstanceId, "claude-sonnet-4-6", [
      { id: "effort", value: "high" },
    ]),
    orchestrator: createModelSelection(codexInstanceId, "gpt-5.4"),
  };

  await using _screen = await render(
    <ControlledAgentTeamSettings
      initialRoles={initialRoles}
      initialAssignments={initialAssignments}
    />,
    { container: mount.container },
  );

  // Orchestrator fallback defaults to "None", while Coder shows its assigned fallback and reset action.
  const orchestratorFallback = page.getByRole("button", { name: /^Team 2 Orchestrator model\b/ });
  await expect.element(orchestratorFallback).toHaveTextContent("None");
  await expect.element(page.getByRole("button", { name: "agent team" })).toBeVisible();

  // Verify 300px panel layout wraps without horizontal overflow on the role header row.
  const coderInput = page.getByRole("textbox", { name: "Coder role name" }).element();
  const inputWrapper = coderInput.closest<HTMLElement>(".w-36");
  const headerRow = coderInput.closest<HTMLElement>(".flex-wrap");
  expect(inputWrapper).not.toBeNull();
  expect(headerRow).not.toBeNull();
  expect(headerRow!.scrollWidth).toBeLessThanOrEqual(headerRow!.clientWidth + 1);

  // Switching Coder's fallback from Claude (effort) to Codex (reasoningEffort) sanitizes stale options.
  await page.getByRole("button", { name: /^Team 2 Coder model\b/ }).click();
  await userEvent.keyboard("GPT-5.4");
  await page.getByRole("option", { name: /GPT-5\.4/ }).click();
  const switchedPatch = state.onPatch.mock.calls.at(-1)?.[0] as
    | Partial<UnifiedSettings>
    | undefined;
  const switchedCoder = switchedPatch?.agentRoles?.find((role) => role.id === "coder");
  expect(switchedCoder?.fallbackModelSelection).toEqual(
    createModelSelection(codexInstanceId, "gpt-5.4"),
  );
  await expect
    .element(page.getByRole("button", { name: /^Team 1 Coder model\b/ }))
    .toHaveTextContent("Sonnet 4.6High");

  // Clearing primary model keeps Coder's fallback intact.
  await page.getByRole("button", { name: "Clear Team 1 Coder model", exact: true }).click();
  expect(state.onPatch.mock.calls.at(-1)?.[0].agentRoleAssignments?.coder).toBeUndefined();
  expect(state.onPatch.mock.calls.at(-1)?.[0].agentRoleAssignments?.orchestrator).toEqual(
    initialAssignments.orchestrator,
  );
  await expect
    .element(page.getByRole("button", { name: /^Team 2 Coder model\b/ }))
    .toHaveTextContent("GPT-5.4");
  await expect
    .element(page.getByRole("button", { name: /^Team 1 Coder model\b/ }))
    .toHaveTextContent("Unassigned");
  await expect
    .element(page.getByRole("button", { name: "Clear Team 2 Coder model" }))
    .toBeVisible();

  // Clearing Coder's fallback leaves the other primary assignment intact.
  await page.getByRole("button", { name: "Clear Team 2 Coder model" }).click();
  await expect
    .element(page.getByRole("button", { name: /^Team 2 Coder model\b/ }))
    .toHaveTextContent("None");
  await expect
    .element(page.getByRole("button", { name: "Clear Team 1 Orchestrator model" }))
    .toBeVisible();

  // Setting a fallback on Orchestrator marks team settings dirty again, and team Reset restores defaults.
  await orchestratorFallback.click();
  await userEvent.keyboard("GPT-5.4");
  await page.getByRole("option", { name: /GPT-5\.4/ }).click();
  const resetBtn = page.getByRole("button", { name: "agent team" });
  await expect.element(resetBtn).toBeVisible();
  await resetBtn.click();
  await expect.element(orchestratorFallback).toHaveTextContent("None");
  expect(state.onPatch.mock.calls.at(-1)?.[0]).toEqual({
    agentRoles: [...DEFAULT_AGENT_ROLES],
    agentRoleAssignments: {},
  });
});

it("clamps the review rounds input on blur when the saved value is already 100", async () => {
  state.onPatch.mockReset();
  const settings: UnifiedSettings = {
    ...DEFAULT_UNIFIED_SETTINGS,
    adaptiveExecution: {
      ...DEFAULT_UNIFIED_SETTINGS.adaptiveExecution,
      orchestrationPolicy: {
        ...DEFAULT_UNIFIED_SETTINGS.adaptiveExecution.orchestrationPolicy,
        maxReviewRounds: 100,
      },
    },
  };

  await using _screen = await render(
    <AgentTeamSettings
      entries={entries}
      providers={providers}
      settings={settings}
      environmentId={null}
      scopeKey="test-adaptive-scope"
      mixed={false}
      modelDisabledReason={() => null}
    />,
  );

  const input = page.getByRole("spinbutton", { name: "Max review rounds" });
  await input.fill("101");
  await userEvent.tab();
  await expect.element(input).toHaveValue(100);
  expect(state.onPatch).not.toHaveBeenCalled();
});

it("commits role renames on blur and preserves usageSaver when resetting adaptive strategy", async () => {
  state.onPatch.mockReset();
  using mount = narrowContainer();

  function ControlledMixedSettings() {
    const [settings, setSettings] = useState<UnifiedSettings>(() => ({
      ...DEFAULT_UNIFIED_SETTINGS,
      adaptiveExecution: {
        ...DEFAULT_UNIFIED_SETTINGS.adaptiveExecution,
        executionMode: "hybrid",
        usageSaver: {
          mode: "efficiency-first",
          preserveVerificationQuality: false,
        },
      },
    }));
    state.onPatch.mockImplementation((patch: Partial<UnifiedSettings>) => {
      setSettings((prev) => ({
        ...prev,
        ...patch,
      }));
    });
    return (
      <AgentTeamSettings
        entries={entries}
        providers={providers}
        settings={settings}
        environmentId={null}
        scopeKey="test-adaptive-scope"
        mixed={false}
        modelDisabledReason={() => null}
      />
    );
  }

  await using _screen = await render(<ControlledMixedSettings />, { container: mount.container });

  const coderInput = page.getByRole("textbox", { name: "Coder role name" });
  await coderInput.fill("Implementer");
  await page.getByRole("textbox", { name: "Orchestrator role name" }).click();
  await expect
    .poll(() =>
      state.onPatch.mock.calls.some((call) =>
        (call[0] as Partial<UnifiedSettings>).agentRoles?.some(
          (role) => role.label === "Implementer",
        ),
      ),
    )
    .toBe(true);

  const strategyReset = page.getByRole("button", { name: "execution strategy" });
  await expect.element(strategyReset).toBeVisible();
  await strategyReset.click();
  const adaptivePatch = state.onPatch.mock.calls.at(-1)?.[0] as
    | Partial<UnifiedSettings>
    | undefined;
  expect(adaptivePatch?.adaptiveExecution).toEqual({
    ...DEFAULT_UNIFIED_SETTINGS.adaptiveExecution,
    usageSaver: {
      mode: "efficiency-first",
      preserveVerificationQuality: false,
    },
  });
});
