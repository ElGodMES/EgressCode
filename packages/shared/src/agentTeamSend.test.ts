import {
  DEFAULT_AGENT_ROLES,
  type ModelSelection,
  ProviderInstanceId,
} from "@egresscode/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  type AgentTeamProviderSnapshot,
  buildAgentTeamLeadPrompt,
  hasAgentTeamLeadPreamble,
  isAgentTeamThread,
  resolveTeamSelectionsFromRoleAssignments,
  sanitizeModelSelectionOptions,
} from "./agentTeamSend.ts";

describe("agent team lead preamble", () => {
  it.each([
    ["You are leading an agent team. Orchestrate the work.", true],
    ["Ultrathink:\r\n\r\nYou are leading this agent team. Keep going.", true],
    ["Quoted below:\n > You are leading an agent team.", false],
    ["Quoted below:\n>> You are leading this agent team.", false],
    ['What does "You are leading an agent team." mean?', false],
  ] as const)("detects an unquoted preamble in %j", (text, expected) => {
    expect(hasAgentTeamLeadPreamble(text)).toBe(expected);
    expect(isAgentTeamThread([{ text }])).toBe(expected);
  });
});

describe("sanitizeModelSelectionOptions", () => {
  it("keeps supported options in order and omits the property when none are supported", () => {
    const target = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
    const effort = { id: "effort", value: "high" };
    const speed = { id: "speed", value: true };
    const selection: ModelSelection = { ...target, options: [effort, speed] };

    expect(sanitizeModelSelectionOptions(selection, new Set(["speed"]))).toEqual({
      ...target,
      options: [speed],
    });
    expect(sanitizeModelSelectionOptions(selection, [])).toEqual(target);
    for (const supported of [null, undefined, ["speed", "effort"]]) {
      expect(sanitizeModelSelectionOptions(selection, supported)).toBe(selection);
    }
  });
});

describe("buildAgentTeamLeadPrompt", () => {
  const claudeId = ProviderInstanceId.make("claude");
  const codexId = ProviderInstanceId.make("codex");
  const geminiId = ProviderInstanceId.make("antigravity");

  const providers = new Map<ProviderInstanceId, AgentTeamProviderSnapshot>([
    [
      claudeId,
      {
        instanceId: claudeId,
        displayName: "Claude",
        enabled: true,
        isAvailable: true,
        status: "ready",
      },
    ],
    [
      codexId,
      {
        instanceId: codexId,
        displayName: "Codex",
        enabled: true,
        isAvailable: true,
        status: "ready",
      },
    ],
    [
      geminiId,
      {
        instanceId: geminiId,
        displayName: "Antigravity",
        enabled: true,
        isAvailable: false,
        status: "warning",
      },
    ],
  ]);

  const providerFor = (instanceId: ProviderInstanceId) => providers.get(instanceId);

  it("builds initial launch prompt with parallel-safe checklist rules, roster options, and orchestratorSelection", () => {
    const orchestrator: ModelSelection = {
      instanceId: claudeId,
      model: "claude-opus-4-6",
      options: [{ id: "effort", value: "high" }],
    };
    const planner: ModelSelection = {
      instanceId: claudeId,
      model: "claude-opus-4-6",
      options: [{ id: "effort", value: "medium" }],
    };
    const coder: ModelSelection = {
      instanceId: codexId,
      model: "gpt-5.4",
      options: [{ id: "reasoningEffort", value: "high" }],
    };
    const designer: ModelSelection = {
      instanceId: geminiId,
      model: "gemini-3.1-pro",
    };
    const defaultInspector: ModelSelection = {
      instanceId: codexId,
      model: "gpt-5.4-mini",
    };
    const roleAssignments = { orchestrator, planner, coder, designer };

    const result = buildAgentTeamLeadPrompt({
      selections: resolveTeamSelectionsFromRoleAssignments(roleAssignments),
      roleAssignments,
      roles: DEFAULT_AGENT_ROLES,
      isFollowUp: false,
      providerFor,
      defaultInspectorSelection: defaultInspector,
    });

    expect(result).not.toBeNull();
    expect(result?.orchestratorSelection).toEqual(orchestrator);

    const leadPrompt = result!.leadPrompt;
    expect(leadPrompt).toContain("Orchestrator leading an agent team across workspace roots.");
    expect(leadPrompt).toContain("You are leading an agent team.");
    expect(leadPrompt).not.toContain("at most one item `in_progress` at a time");
    expect(leadPrompt).toContain(
      "multiple items may be `in_progress` concurrently across parallel teammates or independent workstreams (at most one `in_progress` item per active assignee/workstream, aligned with Rule 7) so parallel teammates can mark their assigned item `in_progress` and `completed`.",
    );
    expect(leadPrompt).toContain(
      'Prefer `mode: "wait"` (`timeoutMs: 300000`, default `120000`) when a single sequential teammate (Inspector, Planner, single Coder, Reviewer) blocks the next step',
    );
    expect(leadPrompt).toContain(
      'if `mode: "wait"` returns `waitTimedOut: true` (`status: "running"`), end your turn and let completion wake the thread (never poll `task_status`).',
    );
    expect(leadPrompt).toContain(
      "immediately dispatch ready tasks to Coder/Designer (in parallel when file scopes do not overlap)",
    );
    expect(leadPrompt).toContain(
      "ensure its `ec_checklist` item is `completed` (teammates mark their own `in_progress`/`completed`), and dispatch ready non-overlapping tasks.",
    );
    expect(leadPrompt).toContain(
      'Planning phase: For multi-step implementation, delegate to Planner first with `role: "planner"` to populate `ec_checklist` and append findings to `ec_scratchpad` (`action: "append"`), then immediately dispatch ready items to Coder/Designer (in parallel when file scopes do not overlap).',
    );
    expect(leadPrompt).toContain(
      'Planner (Claude): providerInstanceId "claude", model "claude-opus-4-6", options [{"id":"effort","value":"medium"}].',
    );
    expect(leadPrompt).toContain(
      'Coder (Codex): providerInstanceId "codex", model "gpt-5.4", options [{"id":"reasoningEffort","value":"high"}].',
    );
    expect(leadPrompt).toContain(
      'Designer (Antigravity): providerInstanceId "antigravity", model "gemini-3.1-pro".',
    );
    expect(leadPrompt).toContain("(provider unavailable, report it instead of delegating to it)");
    expect(leadPrompt).toContain(
      'Inspector (Codex): providerInstanceId "codex", model "gpt-5.4-mini".',
    );
    expect(leadPrompt).toContain("User request:");
  });

  it("preserves updated orchestratorSelection and concise follow-up instructions on existing team threads", () => {
    const initialOrchestrator: ModelSelection = {
      instanceId: claudeId,
      model: "claude-sonnet-4-6",
    };
    const updatedOrchestrator: ModelSelection = {
      instanceId: codexId,
      model: "gpt-5.4",
      options: [{ id: "reasoningEffort", value: "high" }],
    };
    const coder: ModelSelection = {
      instanceId: claudeId,
      model: "claude-sonnet-4-6",
    };

    const initialLaunch = buildAgentTeamLeadPrompt({
      selections: [initialOrchestrator, coder],
      roleAssignments: { orchestrator: initialOrchestrator, coder },
      isFollowUp: false,
      providerFor,
    });
    expect(initialLaunch).not.toBeNull();
    expect(isAgentTeamThread([{ text: `${initialLaunch!.leadPrompt}\n\nShip feature` }])).toBe(
      true,
    );

    const followUp = buildAgentTeamLeadPrompt({
      selections: [updatedOrchestrator, coder],
      roleAssignments: { orchestrator: updatedOrchestrator, coder },
      isFollowUp: true,
      providerFor,
    });

    expect(followUp).not.toBeNull();
    expect(followUp?.orchestratorSelection).toEqual(updatedOrchestrator);
    expect(followUp?.leadPrompt).toContain("You are leading this agent team.");
    expect(followUp?.leadPrompt).toContain(
      "Turn 1 team rules (Rules 1–12) and teammate roster still apply.",
    );
    expect(followUp?.leadPrompt).toContain("User follow-up request:");
    expect(followUp?.leadPrompt).not.toContain("You are leading an agent team.");
    expect(followUp?.leadPrompt).not.toContain("Teammates:");
  });

  it("returns null when orchestrator is unassigned or its provider is not ready", () => {
    const coder: ModelSelection = { instanceId: codexId, model: "gpt-5.4" };
    const unavailableOrchestrator: ModelSelection = {
      instanceId: geminiId,
      model: "gemini-3.1-pro",
    };

    expect(
      buildAgentTeamLeadPrompt({
        selections: [coder],
        roleAssignments: { coder },
        isFollowUp: false,
        providerFor,
      }),
    ).toBeNull();

    expect(
      buildAgentTeamLeadPrompt({
        selections: [unavailableOrchestrator, coder],
        roleAssignments: { orchestrator: unavailableOrchestrator, coder },
        isFollowUp: true,
        providerFor,
      }),
    ).toBeNull();
  });
});
