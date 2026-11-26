import {
  ALL_BUILT_IN_AGENT_ROLES,
  DEFAULT_AGENT_ROLES,
  type ModelSelection,
  ProviderInstanceId,
} from "@egresscode/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  type AgentTeamProviderSnapshot,
  buildAgentTeamLeadPrompt,
  formatAgentTeamLeadPrompt,
  hasAgentTeamLeadPreamble,
  initialAgentTeamRequest,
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
    const roleAssignments = { orchestrator, planner, coder, designer, reviewer: coder };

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
    expect(leadPrompt.startsWith("You are leading an agent team.")).toBe(true);
    expect(hasAgentTeamLeadPreamble(leadPrompt)).toBe(true);
    expect(new TextEncoder().encode(leadPrompt).length).toBeLessThan(4200);
    for (const behavior of [
      "checklistItemId",
      "recordToScratchpad",
      "handoffTaskIds",
      'tier: "routine"',
      'tier: "complex"',
      "timeoutMs <= 150000",
      'isolation: "worktree"',
      "resumeFromTaskId",
    ]) {
      expect(leadPrompt).toContain(behavior);
    }
    expect(leadPrompt).toMatch(
      /first cap hit.*concrete progress.*without repeating errors.*self-extend once/,
    );
    expect(leadPrompt).toMatch(/later extensions or stalled rounds.*explicit user approval/);
    expect(leadPrompt).toContain(
      "On transient MCP disconnect from `delegate_task`, immediately retry once with the exact same `clientRequestId`.",
    );
    expect(leadPrompt).toContain(
      "Call `ec_build_hint` per root (`path` + read/written `files`) before build/release",
    );
    const executionLoop = leadPrompt.split("12. Execution loop:")[1];
    expect(executionLoop).toContain('Use the returned `summary` after `mode: "wait"`');
    expect(executionLoop).toContain('For `mode: "async"` wakeups, call `task_status` only');
    expect(executionLoop?.match(/task_status/g)).toHaveLength(1);
    expect(leadPrompt).not.toContain("\u2014");
    expect(leadPrompt).toContain("Omit the id when Planner creates a multi-item checklist.");
    for (const routingRule of [
      "fast path (<=2 files",
      "skip Planner",
      'isolation: "shared"',
      'isolation: "worktree"',
      "land verified worktree Coder diffs into parent checkout",
      "auto-injected summaries",
      "never duplicate or leak Coder prose to Reviewer",
      "zero-chat/zero-scratchpad Reviewer",
      "handoffTaskIds: [coderTaskId]",
      'Route Reviewer FAIL findings back to Coder (`role: "implementation"`) instead of editing directly',
      "Orchestrator marks ec_checklist completed with verificationEvidence only after Reviewer PASS.",
      "ALL checklist items are completed and verified by Reviewer",
    ]) {
      expect(leadPrompt).toContain(routingRule);
    }
    for (const capability of [
      'role "planner"; read-only planning in ec_checklist and ec_scratchpad',
      'role "implementation"; scoped implementation, targeted tests, and verification',
      'role "design"; UI/UX layout, state, and visual acceptance specs',
      'role "review"; independent diff and test verification (read-only)',
      'role "inspector"; fast read-only bounded ec_ws_* workspace probes (<=3 active/thread)',
    ]) {
      expect(leadPrompt).toContain(capability);
    }
    expect(leadPrompt).not.toContain("Brief:");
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

  it("emits ACP mode options on Reviewer Teammates lines when sanitizeSelection preserves undefined descriptors", () => {
    const devinId = ProviderInstanceId.make("acpRegistry_devin");
    const orchestrator: ModelSelection = {
      instanceId: claudeId,
      model: "claude-opus-4-6",
    };
    const reviewer: ModelSelection = {
      instanceId: devinId,
      model: "default",
      options: [{ id: "mode", value: "smart" }],
    };
    const allProviders = new Map<ProviderInstanceId, AgentTeamProviderSnapshot>([
      ...providers,
      [
        devinId,
        {
          instanceId: devinId,
          displayName: "Devin",
          enabled: true,
          isAvailable: true,
          status: "ready",
        },
      ],
    ]);

    const preserved = formatAgentTeamLeadPrompt({
      selections: [orchestrator, reviewer],
      roles: DEFAULT_AGENT_ROLES,
      roleAssignments: new Map([
        ["orchestrator", orchestrator],
        ["reviewer", reviewer],
      ]),
      leadSelection: orchestrator,
      providerFor: (instanceId) => allProviders.get(instanceId),
      sanitizeSelection: (selection) => sanitizeModelSelectionOptions(selection, undefined),
      isFollowUp: false,
    });
    expect(preserved).toContain(
      '- Reviewer (Devin): providerInstanceId "acpRegistry_devin", model "default", options [{"id":"mode","value":"smart"}].',
    );

    const stripped = formatAgentTeamLeadPrompt({
      selections: [orchestrator, reviewer],
      roles: DEFAULT_AGENT_ROLES,
      roleAssignments: new Map([
        ["orchestrator", orchestrator],
        ["reviewer", reviewer],
      ]),
      leadSelection: orchestrator,
      providerFor: (instanceId) => allProviders.get(instanceId),
      sanitizeSelection: (selection) => sanitizeModelSelectionOptions(selection, []),
      isFollowUp: false,
    });
    expect(stripped).toContain(
      '- Reviewer (Devin): providerInstanceId "acpRegistry_devin", model "default".',
    );
    expect(stripped).not.toContain('"mode"');
  });

  it("preserves custom lead and teammate prompts", () => {
    const orchestrator = { instanceId: claudeId, model: "claude-opus-4-6" };
    const coder = { instanceId: codexId, model: "gpt-5.4" };
    const result = buildAgentTeamLeadPrompt({
      selections: [orchestrator, coder],
      roleAssignments: { orchestrator, coder },
      roles: [
        { id: "orchestrator", label: "Orchestrator", prompt: "Custom lead brief" },
        { id: "coder", label: "Coder", prompt: "Custom coder brief" },
      ],
      isFollowUp: false,
      providerFor,
    });

    expect(result?.leadPrompt).toContain("Custom lead brief\n\nYou are leading an agent team.");
    expect(result?.leadPrompt).toContain("Brief: Custom coder brief");
    expect(hasAgentTeamLeadPreamble(result?.leadPrompt ?? "")).toBe(true);
  });

  it("emits exact delegate_task role capability lines for specialist roles and preserves custom prompts", () => {
    const orchestrator: ModelSelection = { instanceId: claudeId, model: "claude-opus-4-6" };
    const claudeSpecialist: ModelSelection = { instanceId: claudeId, model: "claude-sonnet-4-6" };
    const codexSpecialist: ModelSelection = { instanceId: codexId, model: "gpt-5.4" };
    const roleAssignments = {
      orchestrator,
      architect: claudeSpecialist,
      researcher: claudeSpecialist,
      implementer: codexSpecialist,
      debugger: codexSpecialist,
      "security-reviewer": claudeSpecialist,
      "test-engineer": codexSpecialist,
      "performance-specialist": codexSpecialist,
      "integration-specialist": codexSpecialist,
    };

    const result = buildAgentTeamLeadPrompt({
      selections: resolveTeamSelectionsFromRoleAssignments(roleAssignments),
      roleAssignments,
      roles: ALL_BUILT_IN_AGENT_ROLES,
      isFollowUp: false,
      providerFor,
    });

    const leadPrompt = result!.leadPrompt;
    expect(leadPrompt).not.toContain("\u2014");
    expect(leadPrompt).not.toContain("Brief:");
    for (const capability of [
      'role "planner"; read-only system boundaries, contracts, and workstream splits',
      'role "research"; read-only codebase evidence and symbol verification',
      'role "implementation"; scoped edits and targeted ec_verify',
      'role "implementation"; deterministic reproduction, failing test first, minimal fix',
      'role "review"; independent zero-context security and boundary audit',
      'role "test"; deterministic behavior tests and verification',
      'role "implementation"; measured hot-path optimization and ec_verify',
      'role "implementation"; cross-surface wiring and parity verification',
    ]) {
      expect(leadPrompt).toContain(capability);
    }

    const customOverride = buildAgentTeamLeadPrompt({
      selections: [orchestrator, claudeSpecialist],
      roleAssignments: { orchestrator, architect: claudeSpecialist },
      roles: ALL_BUILT_IN_AGENT_ROLES.map((role) =>
        role.id === "architect" ? { ...role, prompt: "Custom architect brief" } : role,
      ),
      isFollowUp: false,
      providerFor,
    });

    expect(customOverride?.leadPrompt).toContain("Brief: Custom architect brief");
    expect(customOverride?.leadPrompt).not.toContain('role "planner"; read-only system boundaries');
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
      "Turn 1 team rules (Rules 1-12) and teammate roster still apply.",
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

  it("extracts initialAgentTeamRequest structurally without false positives or follow-up truncation", () => {
    const orchestrator: ModelSelection = { instanceId: claudeId, model: "claude-sonnet-4-6" };
    const coder: ModelSelection = { instanceId: codexId, model: "gpt-5.4" };

    const turn1 = buildAgentTeamLeadPrompt({
      selections: [orchestrator, coder],
      roleAssignments: { orchestrator, coder },
      isFollowUp: false,
      providerFor,
    });
    const quotedBody = "Fix the parser.\n\nExample:\nUser follow-up request:\nKeep me intact";
    expect(initialAgentTeamRequest(`${turn1!.leadPrompt}\n\n${quotedBody}`)).toBe(quotedBody);

    const customTurn1 = buildAgentTeamLeadPrompt({
      selections: [orchestrator, coder],
      roleAssignments: { orchestrator, coder },
      roles: DEFAULT_AGENT_ROLES.map((role) =>
        role.id === "orchestrator" ? { ...role, prompt: "Custom Lead Header." } : role,
      ),
      isFollowUp: false,
      providerFor,
    });
    expect(
      initialAgentTeamRequest(`${customTurn1!.leadPrompt}\n\nShip feature`, {
        customOrchestratorPrompt: "Custom Lead Header.",
      }),
    ).toBe("Ship feature");

    const followUp = buildAgentTeamLeadPrompt({
      selections: [orchestrator, coder],
      roleAssignments: { orchestrator, coder },
      isFollowUp: true,
      providerFor,
    });
    expect(
      initialAgentTeamRequest(`${followUp!.leadPrompt}\n\nContinue`, {
        hasLaunchAssignments: true,
      }),
    ).toBeUndefined();

    expect(
      initialAgentTeamRequest("You are leading an agent team.\n\nUser request:\nPlain user note", {
        hasLaunchAssignments: true,
      }),
    ).toBeUndefined();
    expect(
      initialAgentTeamRequest(
        "Here is an excerpt:\nYou are leading an agent team.\n\nUser request:\nPlain user note",
        { hasLaunchAssignments: true },
      ),
    ).toBeUndefined();
  });
});
