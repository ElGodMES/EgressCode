import {
  ALL_BUILT_IN_AGENT_ROLES,
  BRANCH_WORKTREE_ISOLATION_INSTRUCTIONS,
  DEFAULT_AGENT_ROLES,
  PRE_BOUNDED_REVIEW_TEAM_ROLE_PROMPTS,
  PRE_CODER_100_CALL_TEAM_ROLE_PROMPTS,
  PREVIOUS_TEAM_ROLE_PROMPTS,
  type ModelSelection,
  ProviderInstanceId,
  ServerSettings,
} from "@egresscode/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  type AgentTeamProviderSnapshot,
  agentTeamTeammateLane,
  buildAgentTeamLeadPrompt,
  formatAgentTeamLeadPrompt,
  hasAgentTeamLeadPreamble,
  effectiveAgentTeams,
  implicitAgentTeamTeammateId,
  initialAgentTeamRequest,
  isAgentTeamThread,
  moveAgentTeam,
  resolveAgentTeamAssignments,
  resolveTeamSelectionsFromRoleAssignments,
  sanitizeModelSelectionOptions,
} from "./agentTeamSend.ts";

const decodeServerSettings = Schema.decodeUnknownSync(ServerSettings);

it("uses exact configured role IDs rather than legacy request aliases to choose a lane", () => {
  expect(agentTeamTeammateLane("performance-specialist")).toBe("inspector");
  expect(agentTeamTeammateLane("performance-inspector")).toBe("general");
  expect(agentTeamTeammateLane("Coder")).toBe("general");
});

it("resolves implicit roster teammate IDs only for implicit role lanes", () => {
  expect(implicitAgentTeamTeammateId("implementation")).toBe("coder");
  expect(implicitAgentTeamTeammateId("design")).toBe("designer");
  expect(implicitAgentTeamTeammateId("review")).toBe("reviewer");
  expect(implicitAgentTeamTeammateId("research")).toBe("researcher");
  expect(implicitAgentTeamTeammateId("test")).toBe("test-engineer");
  expect(implicitAgentTeamTeammateId("planner")).toBeUndefined();
  expect(implicitAgentTeamTeammateId("inspector")).toBeUndefined();
  expect(implicitAgentTeamTeammateId("general")).toBeUndefined();
  expect(implicitAgentTeamTeammateId(undefined)).toBeUndefined();
});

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

describe("resolveAgentTeamAssignments", () => {
  it("keeps each roster separate and preserves distinct options", () => {
    const instanceId = ProviderInstanceId.make("codex");
    const primary = { instanceId, model: "same", options: [{ id: "effort", value: "high" }] };
    const secondary = { instanceId, model: "same", options: [{ id: "effort", value: "low" }] };
    const orchestratorRole = DEFAULT_AGENT_ROLES.find(({ id }) => id === "orchestrator")!;
    const coderRole = DEFAULT_AGENT_ROLES.find(({ id }) => id === "coder")!;
    const roles = [
      { ...orchestratorRole, fallbackModelSelection: secondary },
      { ...coderRole, fallbackModelSelection: null },
    ];
    const assignments = { [roles[1]!.id]: primary };
    expect(resolveAgentTeamAssignments("team1", roles, assignments)).toEqual(assignments);
    expect(resolveAgentTeamAssignments("team2", roles, assignments)).toEqual({
      [roles[0]!.id]: secondary,
    });
    expect(resolveAgentTeamAssignments("team1", roles, undefined)).toEqual({});
    expect(resolveAgentTeamAssignments("team2", [], assignments)).toEqual({});
  });

  it("excludes built-in planner from named, legacy primary, and fallback team assignments while preserving custom roles and inputs", () => {
    const instanceId = ProviderInstanceId.make("codex");
    const lead = { instanceId, model: "lead" };
    const plannerSel = { instanceId, model: "planner-model" };
    const coderSel = { instanceId, model: "coder-model" };
    const customPlannerSel = { instanceId, model: "custom-planner-model" };
    const protoSel = { instanceId, model: "proto-model" };

    const teamAssignments: Record<string, ModelSelection> = Object.create(null);
    teamAssignments.orchestrator = lead;
    teamAssignments.planner = plannerSel;
    teamAssignments.coder = coderSel;
    teamAssignments["custom-planner"] = customPlannerSel;
    teamAssignments["__proto__"] = protoSel;
    const teams = [
      { id: "team1", label: "Team 1", assignments: teamAssignments },
      {
        id: "cheap-models",
        label: "Cheap",
        assignments: { orchestrator: lead, planner: plannerSel },
      },
    ];

    const resolvedNamed = resolveAgentTeamAssignments("cheap-models", [], undefined, teams);
    expect(resolvedNamed).toEqual({ orchestrator: lead });
    expect(Object.hasOwn(resolvedNamed, "planner")).toBe(false);
    expect(teams[1]!.assignments.planner).toEqual(plannerSel);

    const resolvedTeam1FromList = resolveAgentTeamAssignments("team1", [], undefined, teams);
    expect(Object.entries(resolvedTeam1FromList)).toEqual([
      ["orchestrator", lead],
      ["coder", coderSel],
      ["custom-planner", customPlannerSel],
      ["__proto__", protoSel],
    ]);
    expect(Object.hasOwn(resolvedTeam1FromList, "planner")).toBe(false);
    expect(Object.hasOwn(resolvedTeam1FromList, "__proto__")).toBe(true);
    expect(teamAssignments.planner).toEqual(plannerSel);

    const resolvedLegacyPrimary = resolveAgentTeamAssignments("team1", [], teamAssignments);
    expect(Object.entries(resolvedLegacyPrimary)).toEqual([
      ["orchestrator", lead],
      ["coder", coderSel],
      ["custom-planner", customPlannerSel],
      ["__proto__", protoSel],
    ]);
    expect(Object.hasOwn(resolvedLegacyPrimary, "planner")).toBe(false);

    const legacyRoles = [
      { id: "orchestrator", label: "Orchestrator", fallbackModelSelection: lead },
      { id: "planner", label: "Planner", fallbackModelSelection: plannerSel },
      { id: "coder", label: "Coder", fallbackModelSelection: coderSel },
      { id: "custom-planner", label: "Planner", fallbackModelSelection: customPlannerSel },
    ];
    const resolvedLegacyFallback = resolveAgentTeamAssignments("team2", legacyRoles, undefined);
    expect(resolvedLegacyFallback).toEqual({
      orchestrator: lead,
      coder: coderSel,
      "custom-planner": customPlannerSel,
    });
    expect(Object.hasOwn(resolvedLegacyFallback, "planner")).toBe(false);
  });

  it("resolves named team rosters instead of the legacy fallback slots", () => {
    const instanceId = ProviderInstanceId.make("codex");
    const lead = { instanceId, model: "lead" };
    const cheapLead = { instanceId, model: "cheap-lead" };
    const cheapCoder = { instanceId, model: "cheap-coder" };
    const teams = [
      {
        id: "cheap-models",
        label: "Cheap models",
        assignments: { orchestrator: cheapLead, coder: cheapCoder },
      },
    ];

    expect(resolveAgentTeamAssignments("cheap-models", [], undefined, teams)).toEqual({
      orchestrator: cheapLead,
      coder: cheapCoder,
    });
    // A canonical team list means team1 no longer implicitly reads the legacy primary map.
    expect(resolveAgentTeamAssignments("team1", [], { orchestrator: lead }, teams)).toEqual({});
    expect(
      effectiveAgentTeams({
        agentTeams: null,
        agentRoles: [{ id: "orchestrator", label: "Lead", fallbackModelSelection: cheapLead }],
        agentRoleAssignments: { orchestrator: lead },
        fallbackTeams: [],
      }),
    ).toEqual([
      { id: "team1", label: "Team 1", assignments: { orchestrator: lead } },
      { id: "team2", label: "Team 2", assignments: { orchestrator: cheapLead } },
    ]);

    expect(
      effectiveAgentTeams({
        agentTeams: null,
        agentRoles: [{ id: "orchestrator", label: "Renamed lead" }],
        agentRoleAssignments: null,
        fallbackTeams: [
          { id: "team1", label: "Strong models", assignments: { orchestrator: lead } },
          { id: "team2", label: "Fallbacks", assignments: { orchestrator: cheapLead } },
          { id: "cheap-models", label: "Cheap models", assignments: { coder: cheapCoder } },
        ],
      }),
    ).toEqual([
      { id: "team1", label: "Strong models", assignments: { orchestrator: lead } },
      { id: "team2", label: "Fallbacks", assignments: {} },
      { id: "cheap-models", label: "Cheap models", assignments: { coder: cheapCoder } },
    ]);
  });

  it.each(["__proto__", "constructor"])(
    "preserves a %s role as an enumerable assignment with options",
    (id) => {
      const selection = {
        instanceId: ProviderInstanceId.make("codex"),
        model: "same",
        options: [{ id: "effort", value: "low" }],
      };
      const roles = [{ ...DEFAULT_AGENT_ROLES[0]!, id, fallbackModelSelection: selection }];
      const resolved = resolveAgentTeamAssignments("team2", roles, undefined);

      expect(Object.entries(resolved)).toEqual([[id, selection]]);
      expect(Object.hasOwn(resolved, id)).toBe(true);
    },
  );

  it("keeps bound team ids stable and preserves priority order across reordering", () => {
    const instanceId = ProviderInstanceId.make("codex");
    const strongLead = { instanceId, model: "strong-lead" };
    const fallbackLead = { instanceId, model: "fallback-lead" };
    const cheapLead = { instanceId, model: "cheap-lead" };
    const teams = [
      { id: "team1", label: "Strong models", assignments: { orchestrator: strongLead } },
      { id: "team2", label: "Fallbacks", assignments: { orchestrator: fallbackLead } },
      { id: "cheap-models", label: "Cheap models", assignments: { orchestrator: cheapLead } },
    ] as const;

    const movedToTop = moveAgentTeam(teams, 2, 0);
    expect(movedToTop.map((team) => team.id)).toEqual(["cheap-models", "team1", "team2"]);
    expect(resolveAgentTeamAssignments("team1", [], undefined, movedToTop)).toEqual({
      orchestrator: strongLead,
    });
    expect(resolveAgentTeamAssignments("cheap-models", [], undefined, movedToTop)).toEqual({
      orchestrator: cheapLead,
    });

    const clearedTeam1Reordered = [
      { id: "cheap-models", label: "Cheap models", assignments: { orchestrator: cheapLead } },
      { id: "team1", label: "Strong models", assignments: {} },
      { id: "team2", label: "Fallbacks", assignments: { orchestrator: fallbackLead } },
    ];
    expect(
      effectiveAgentTeams({
        agentTeams: null,
        agentRoles: null,
        agentRoleAssignments: null,
        fallbackTeams: clearedTeam1Reordered,
        fallbackRoles: [
          { id: "orchestrator", label: "Lead", fallbackModelSelection: fallbackLead },
        ],
        fallbackAssignments: { orchestrator: cheapLead },
      }),
    ).toEqual(clearedTeam1Reordered);

    expect(
      effectiveAgentTeams({
        agentTeams: null,
        agentRoles: [{ id: "orchestrator", label: "Lead", fallbackModelSelection: strongLead }],
        agentRoleAssignments: null,
        fallbackTeams: movedToTop,
      }),
    ).toEqual([
      { id: "cheap-models", label: "Cheap models", assignments: { orchestrator: cheapLead } },
      { id: "team1", label: "Strong models", assignments: { orchestrator: strongLead } },
      { id: "team2", label: "Fallbacks", assignments: { orchestrator: strongLead } },
    ]);
  });
});

describe("moveAgentTeam", () => {
  it("reorders teams while preserving immutable ids and returns the same reference on no-ops", () => {
    const instanceId = ProviderInstanceId.make("codex");
    const teams = [
      { id: "team1", label: "Team 1", assignments: { orchestrator: { instanceId, model: "m1" } } },
      { id: "team2", label: "Team 2", assignments: { orchestrator: { instanceId, model: "m2" } } },
      { id: "cheap", label: "Cheap", assignments: { orchestrator: { instanceId, model: "m3" } } },
    ] as const;

    const movedUp = moveAgentTeam(teams, 2, 1);
    expect(movedUp.map((team) => team.id)).toEqual(["team1", "cheap", "team2"]);
    expect(movedUp[1]).toBe(teams[2]);

    const movedDown = moveAgentTeam(movedUp, 0, 1);
    expect(movedDown.map((team) => team.id)).toEqual(["cheap", "team1", "team2"]);

    const movedToTop = moveAgentTeam(teams, 2, 0);
    expect(movedToTop.map((team) => team.id)).toEqual(["cheap", "team1", "team2"]);

    expect(moveAgentTeam(teams, 1, 1)).toBe(teams);
    expect(moveAgentTeam(teams, -1, 0)).toBe(teams);
    expect(moveAgentTeam(teams, 0, -1)).toBe(teams);
    expect(moveAgentTeam(teams, 3, 0)).toBe(teams);
    expect(moveAgentTeam(teams, 0, 3)).toBe(teams);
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
    const reviewer = { ...coder, options: [{ id: "reasoningEffort", value: "low" }] };
    const roleAssignments = { orchestrator, planner, coder, designer, reviewer };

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
    const defaultOrchestratorPrompt = DEFAULT_AGENT_ROLES.find(
      (role) => role.id === "orchestrator",
    )?.prompt;
    expect(defaultOrchestratorPrompt).toBeDefined();
    const preSimDefaultOrchestratorPrompt = defaultOrchestratorPrompt!.replace(
      / Follow the SIM memory and branch-isolation rules\.$/u,
      "",
    );
    expect(
      leadPrompt.startsWith(
        `You are leading an agent team.\n\n${preSimDefaultOrchestratorPrompt}\n\nSIM memory:`,
      ),
    ).toBe(true);
    expect(hasAgentTeamLeadPreamble(leadPrompt)).toBe(true);
    expect(leadPrompt).toContain(BRANCH_WORKTREE_ISOLATION_INSTRUCTIONS);
    expect(leadPrompt).not.toContain("never edit master/main in shared checkouts");
    expect(leadPrompt).not.toContain("Use worktree isolation and async for independent edits.");
    expect(new TextEncoder().encode(leadPrompt).length).toBeLessThan(4200);
    expect(leadPrompt).not.toContain("\u2014");
    expect(leadPrompt).not.toContain("Rules:\n1.");
    const previous = PREVIOUS_TEAM_ROLE_PROMPTS.orchestrator.replace(
      / Follow the SIM memory and branch-isolation rules\.$/u,
      "",
    );
    const previousLaunch = leadPrompt.replace(preSimDefaultOrchestratorPrompt, previous);
    expect(initialAgentTeamRequest(`${previousLaunch}\nFix the parser.`)).toBe("Fix the parser.");
    expect(leadPrompt).not.toContain(
      'Delegate read-only surveys to the assigned Planner with role "planner".',
    );
    expect(leadPrompt).not.toContain("Planner (");
    const roster = leadPrompt.split("\n\nTeammates:\n")[1]?.split("\n\n")[0]?.split("\n");
    expect(roster).toEqual([
      '- Coder (Codex): providerInstanceId "codex", model "gpt-5.4", options [{"id":"reasoningEffort","value":"high"}]. role "implementation". Use for: scoped edits, debugging, integration and targeted tests.',
      '- Reviewer (Codex): providerInstanceId "codex", model "gpt-5.4", options [{"id":"reasoningEffort","value":"low"}]. role "review". Use for: independent read-only verification and security review.',
      '- Designer (Antigravity): providerInstanceId "antigravity", model "gemini-3.1-pro". role "design". Use for: UI/UX specs, visual checks.',
      "  (provider unavailable, report it instead of delegating to it)",
    ]);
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

  it("keeps a near-match saved stock prompt on send", () => {
    const previousPrompt =
      "Orchestrator leading an agent team across workspace roots. Give each delegate a self-contained brief with target root and verification criteria, have Reviewer verify changes, and drive every `ec_checklist` item to completion before declaring the task done.";
    const settings = decodeServerSettings({
      agentRoles: [{ id: "orchestrator", label: "Orchestrator", prompt: previousPrompt + " " }],
    });
    const orchestrator = { instanceId: claudeId, model: "claude-opus-4-6" };
    const result = buildAgentTeamLeadPrompt({
      selections: [orchestrator],
      roles: settings.agentRoles,
      roleAssignments: { orchestrator },
      isFollowUp: false,
      providerFor: (instanceId) => providers.get(instanceId),
    });
    expect(result?.leadPrompt.startsWith(previousPrompt + "\n\n")).toBe(true);
  });

  it("preserves the custom lead prompt without exposing teammate briefs in the roster", () => {
    const orchestrator = { instanceId: claudeId, model: "claude-opus-4-6" };
    const coder = { instanceId: codexId, model: "gpt-5.4" };
    const coderOpening = "Inspect the quartz parser";
    const generalOpening = "Verify the amber glossary";
    const auditorOpening = "Reconcile the violet ledger";
    const customPrompt = `${coderOpening}. ${"Review the fixtures. ".repeat(10)}Private tail.`;
    const result = buildAgentTeamLeadPrompt({
      selections: [orchestrator, coder],
      roleAssignments: { orchestrator, coder, general: coder, auditor: coder, constructor: coder },
      roles: [
        { id: "orchestrator", label: "Orchestrator", prompt: "Custom lead brief" },
        { id: "coder", label: "Coder", prompt: customPrompt },
        {
          id: "general",
          label: "Release Planner",
          prompt: `${generalOpening}.\nUse local evidence.`,
        },
        { id: "auditor", label: "Auditor", prompt: `${auditorOpening}.\nUse local evidence.` },
        { id: "constructor", label: "Custom", prompt: "Private glossary instructions." },
      ],
      isFollowUp: false,
      providerFor,
    });

    const leadPrompt = result!.leadPrompt;
    expect(leadPrompt).toContain("Custom lead brief\n\nYou are leading an agent team.");
    const [coderRow, generalRow, auditorRow] = leadPrompt.split("\n\nTeammates:\n")[1]!.split("\n");
    expect(leadPrompt).not.toContain(coderOpening);
    expect(leadPrompt).not.toContain(generalOpening);
    expect(leadPrompt).not.toContain(auditorOpening);
    expect(coderRow).toBe(
      '- Coder (Codex): providerInstanceId "codex", model "gpt-5.4". role "implementation". Use for: scoped edits, debugging, integration and targeted tests.',
    );
    expect(leadPrompt).not.toContain("Delegate read-only surveys to the assigned Planner");
    expect(generalRow).toBe(
      '- Release Planner (Codex): providerInstanceId "codex", model "gpt-5.4". role "general". Use for: general support. teammateId "general".',
    );
    expect(auditorRow).toBe(
      '- Auditor (Codex): providerInstanceId "codex", model "gpt-5.4". role "general". Use for: general support. teammateId "auditor".',
    );
    expect(leadPrompt).not.toContain("Private tail.");
    expect(leadPrompt).not.toContain(customPrompt);
    expect(leadPrompt).toContain('teammateId "auditor"');
    expect(leadPrompt).toContain('teammateId "constructor"');
    expect(leadPrompt).not.toContain("Private glossary instructions.");
    expect(leadPrompt).not.toContain("Brief:");
    expect(hasAgentTeamLeadPreamble(leadPrompt)).toBe(true);
  });

  it("advertises specialist lanes and preserves the lane when a brief is customized", () => {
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
      'role "planner". Use for: read-only system boundaries, contracts, and workstream splits.',
      'role "research". Use for: read-only research.',
      'role "implementation". Use for: scoped edits and targeted ec_verify.',
      'role "implementation". Use for: deterministic reproduction, failing test first, minimal fix.',
      'role "review". Use for: independent zero-context security and boundary audit.',
      'role "test". Use for: behavior tests.',
      '- Performance Inspector (Codex): providerInstanceId "codex", model "gpt-5.4". role "inspector". Use for: read-only bottleneck evidence. teammateId "performance-specialist".',
      'role "implementation". Use for: cross-surface wiring and parity verification.',
    ]) {
      expect(leadPrompt).toContain(capability);
    }

    const performanceAlias = "performance-inspector";
    const aliasPrompt = buildAgentTeamLeadPrompt({
      selections: [orchestrator, codexSpecialist],
      roleAssignments: { orchestrator, [performanceAlias]: codexSpecialist },
      roles: ALL_BUILT_IN_AGENT_ROLES.map((role) =>
        role.id === "performance-specialist" ? { ...role, id: performanceAlias } : role,
      ),
      isFollowUp: false,
      providerFor,
    })!.leadPrompt;
    expect(aliasPrompt).toContain(
      'role "general". Use for: general support. teammateId "performance-inspector".',
    );

    const architectOpening = "Sketch the cobalt boundaries";
    const customOverride = buildAgentTeamLeadPrompt({
      selections: [orchestrator, claudeSpecialist],
      roleAssignments: { orchestrator, architect: claudeSpecialist },
      roles: ALL_BUILT_IN_AGENT_ROLES.map((role) =>
        role.id === "architect"
          ? { ...role, prompt: `${architectOpening}.\nReport interface assumptions.` }
          : role,
      ),
      isFollowUp: false,
      providerFor,
    });

    expect(customOverride?.leadPrompt).not.toContain(architectOpening);
    expect(customOverride?.leadPrompt).toContain(
      'Use for: read-only system boundaries, contracts, and workstream splits. teammateId "architect".',
    );
  });

  it("emits teammateId on the leaf Inspector row when Inspector and Performance Inspector share a model", () => {
    const orchestrator: ModelSelection = { instanceId: claudeId, model: "claude-opus-4-6" };
    const sharedInspectorModel: ModelSelection = { instanceId: codexId, model: "gpt-5.4" };
    const roleAssignments = {
      orchestrator,
      inspector: sharedInspectorModel,
      "performance-specialist": sharedInspectorModel,
    };

    const sharedPrompt = buildAgentTeamLeadPrompt({
      selections: [orchestrator, sharedInspectorModel],
      roleAssignments,
      roles: ALL_BUILT_IN_AGENT_ROLES,
      isFollowUp: false,
      providerFor,
    })!.leadPrompt;
    const sharedRows = sharedPrompt.split("\n\nTeammates:\n")[1]!.split("\n\n")[0]!.split("\n");
    expect(sharedRows).toEqual([
      '- Inspector (Codex): providerInstanceId "codex", model "gpt-5.4". role "inspector". Use for: bounded read-only probes. teammateId "inspector".',
      '- Performance Inspector (Codex): providerInstanceId "codex", model "gpt-5.4". role "inspector". Use for: read-only bottleneck evidence. teammateId "performance-specialist".',
    ]);

    const distinctInspectorOnly = buildAgentTeamLeadPrompt({
      selections: [orchestrator, sharedInspectorModel],
      roleAssignments: { orchestrator, inspector: sharedInspectorModel },
      roles: ALL_BUILT_IN_AGENT_ROLES,
      isFollowUp: false,
      providerFor,
    })!.leadPrompt;
    expect(distinctInspectorOnly).toContain('teammateId "inspector".');

    const distinctPlannerOnly = buildAgentTeamLeadPrompt({
      selections: [orchestrator, sharedInspectorModel],
      roleAssignments: { orchestrator, planner: sharedInspectorModel },
      roles: ALL_BUILT_IN_AGENT_ROLES,
      isFollowUp: false,
      providerFor,
    })!.leadPrompt;
    expect(distinctPlannerOnly).not.toContain("Teammates:");
    expect(distinctPlannerOnly).not.toContain("Planner (");
    expect(distinctPlannerOnly).not.toContain("Teammate (");
    expect(distinctPlannerOnly).not.toContain(
      'Delegate read-only surveys to the assigned Planner with role "planner".',
    );
  });

  it("omits retired built-in planner from formatAgentTeamLeadPrompt without leaking generic models while preserving custom roles", () => {
    const orchestrator: ModelSelection = { instanceId: claudeId, model: "claude-opus-4-6" };
    const legacyPlanner: ModelSelection = { instanceId: codexId, model: "gpt-5.4-mini" };
    const coder: ModelSelection = { instanceId: codexId, model: "gpt-5.4" };
    const customPlanner: ModelSelection = { instanceId: claudeId, model: "claude-sonnet-4-6" };
    const roles = [
      ...DEFAULT_AGENT_ROLES,
      {
        id: "custom-planner",
        label: "Custom Planner",
        prompt: "Custom planning brief.",
      },
    ];

    const prompt = formatAgentTeamLeadPrompt({
      selections: [orchestrator, legacyPlanner, coder, customPlanner],
      roles,
      roleAssignments: new Map<string, ModelSelection>([
        ["orchestrator", orchestrator],
        ["planner", legacyPlanner],
        ["coder", coder],
        ["custom-planner", customPlanner],
      ]),
      leadSelection: orchestrator,
      providerFor,
      isFollowUp: false,
    });

    expect(prompt).not.toContain(
      'Delegate read-only surveys to the assigned Planner with role "planner".',
    );
    expect(prompt).not.toContain("gpt-5.4-mini");
    expect(prompt).not.toContain("- Planner (");
    expect(prompt).not.toContain("- Teammate (");
    const roster = prompt.split("\n\nTeammates:\n")[1]?.split("\n\n")[0]?.split("\n");
    expect(roster).toEqual([
      '- Coder (Codex): providerInstanceId "codex", model "gpt-5.4". role "implementation". Use for: scoped edits, debugging, integration and targeted tests.',
      '- Custom Planner (Claude): providerInstanceId "claude", model "claude-sonnet-4-6". role "general". Use for: general support. teammateId "custom-planner".',
    ]);
  });

  it("names every assigned teammate in a lane even when selections differ", () => {
    const orchestrator = { instanceId: claudeId, model: "claude-opus-4-6" };
    const coder = { instanceId: codexId, model: "gpt-5.4" };
    const debuggerSelection = { instanceId: claudeId, model: "claude-sonnet-4-6" };
    const prompt = (roleAssignments: Record<string, ModelSelection>) =>
      buildAgentTeamLeadPrompt({
        selections: Object.values(roleAssignments),
        roleAssignments,
        roles: ALL_BUILT_IN_AGENT_ROLES,
        isFollowUp: false,
        providerFor,
      })!.leadPrompt;

    const roster = prompt({
      orchestrator,
      coder,
      debugger: debuggerSelection,
      reviewer: debuggerSelection,
      "security-reviewer": coder,
    });
    for (const id of ["coder", "debugger", "reviewer", "security-reviewer"]) {
      expect(roster).toContain(`teammateId "${id}".`);
    }
    expect(prompt({ orchestrator, coder })).not.toContain('teammateId "coder".');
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
      "Turn 1 team instructions and teammate roster still apply.",
    );
    expect(followUp?.leadPrompt).not.toContain("Rules 1-12");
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

  it.each([
    { header: "default", prefix: "", options: { hasLaunchAssignments: true } },
    {
      header: "custom",
      prefix: "Custom Lead Header.\n\n",
      options: { customOrchestratorPrompt: "Custom Lead Header." },
    },
    {
      header: "custom ending in a newline without launch assignments",
      prefix: "Custom Lead Header.\n\n\n",
      options: {
        customOrchestratorPrompt: "Custom Lead Header.\n",
        hasLaunchAssignments: false,
      },
    },
    {
      header: "custom ending in a newline with launch assignments",
      prefix: "Custom Lead Header.\n\n\n",
      options: {
        customOrchestratorPrompt: "Custom Lead Header.\n",
        hasLaunchAssignments: true,
      },
    },
    {
      header: "previous custom",
      prefix: "Previous Custom Lead Header.\n\n",
      options: { hasLaunchAssignments: true },
    },
  ])(
    "extracts the request from a base-revision wrapper with a $header lead header",
    ({ prefix, options }) => {
      // Captured from 3e8315b9bc, not from the current formatter.
      const instructions = `You are leading an agent team. Use \`eccode.delegate_task\`, never native subagents.
Rules:
1. Init: Use Turn 1; fill gaps only. Pass providerInstanceId, model, title, \`target.options\`; skip orchestrator_capabilities. Q&A direct (1 Inspector if needed). For fast path (<=2 files, 1 root, known single-surface scope), skip Planner: 1 item -> Coder shared/wait -> Reviewer wait. Else Inspector/Designer -> Planner -> Coder waves -> land -> Reviewer. \`tier: "routine"\` sweeps; \`tier: "complex"\` arch/security/multi-file. Sequential/dirty: \`isolation: "shared"\`+wait (\`timeoutMs <= 150000\` ACP, default 120000). Parallel: \`isolation: "worktree"\`+async. waitTimedOut: true -> end turn (no poll). On transient MCP disconnect from \`delegate_task\`, immediately retry once with the exact same \`clientRequestId\`. Recover via \`resumeFromTaskId\`.
2. Read-only probes: Inspector (role: "inspector"), wait 1 or async <=3 disjoint; bounded ec_ws_*.
3. Uninjected Roots: Read ec_lesson_read + bounded AGENTS/SKILL; name paths.
4. Builds: Call \`ec_build_hint\` per root (\`path\` + read/written \`files\`) before build/release; wait if clear is false.
5. Checklist: Atomic items (files, acceptanceCriteria, verifyCmd), \`checklistItemId\`, 1 active/assignee, clean baseSha. Omit the id when Planner creates a multi-item checklist.
6. \`recordToScratchpad\`: {heading,author}, <=64 KiB, <50 lines. Dedupe ec_lesson_add after >1 constraint retry.
7. Overlap probes/planning; defer dependents.
8. Retry Coder verify <3 same errors; >=3 (\`circuitBreakerTripped\`): rollback to baseSha -> Planner revises. Below cap: Route Reviewer FAIL findings back to Coder (\`role: "implementation"\`) instead of editing directly.
   At item cap, never relabel/repurpose/add items to bypass. For advisory-only findings on verified patches, record waivers + rationale in ec_scratchpad.
   On first cap hit with concrete progress without repeating errors, self-extend once. For later extensions or stalled rounds, pause dependents and get explicit user approval (<=6 lines).
   Extend via \`ec_checklist\` (\`action: "extend_cap"\`, original \`checklistItemId\`, \`reason\`). Set needed or approved \`additionalReviewRounds\`/\`additionalFixRounds\` (0 if excluded). Breakers and Reviewer PASS still apply.
9. Approvals: User approval before commit/merge/push/release/irreversible ops. Respect BLOCKED_*.
10. \`handoffTaskIds\` for auto-injected summaries; paste uncovered evidence only (never duplicate or leak Coder prose to Reviewer).
11. Coder gets 1 clarification via Orchestrator.
12. Execution loop:
    - Run disjoint slices in parallel; land verified worktree Coder diffs into parent checkout before dependents/final verify.
    - Use the returned \`summary\` after \`mode: "wait"\`. For \`mode: "async"\` wakeups, call \`task_status\` only if no recordToScratchpad or details needed.
    - Dispatch zero-chat/zero-scratchpad Reviewer (role: "review", omit recordToScratchpad; pass checklistItemId + \`handoffTaskIds: [coderTaskId]\`; ec_diff+ec_verify). Orchestrator marks ec_checklist completed with verificationEvidence only after Reviewer PASS. Finish when ALL checklist items are completed and verified by Reviewer.`;
      const planner = `Multi-step: Planner first (role: "planner"); reuse Inspector \`handoffTaskIds\`.`;
      const roster =
        'Teammates:\n- Planner (Codex): providerInstanceId "codex", model "gpt-5.4". role "planner"; read-only planning in ec_checklist and ec_scratchpad.';
      const request = "Build the feature.\n\nUser request:\nKeep this example intact.";
      const text = [prefix + instructions, planner, roster, "User request:", request].join("\n\n");

      expect(initialAgentTeamRequest(text, options)).toBe(request);
    },
  );

  it.each([
    {
      variant: "prior numbered rules",
      capRule: `   Use \`ec_checklist\` (\`action: "extend_cap"\`, original \`checklistItemId\`, \`reason\`) for the exact \`additionalReviewRounds\` and \`additionalFixRounds\` (0 if excluded). At the extension ceiling request +1 fix/+0 reviews.
   On \`granted\`, retry via \`delegate_task\`. On \`awaiting_user\`, pause dependents and wait for Mission Control approval. Breakers and Reviewer PASS still apply.`,
    },
    {
      variant: "prior numbered rules with earlier cap rule",
      capRule: `   On first cap hit with concrete progress without repeating errors, self-extend once. For later extensions or stalled rounds, pause dependents and get explicit user approval (<=6 lines).
   Extend via \`ec_checklist\` (\`action: "extend_cap"\`, original \`checklistItemId\`, \`reason\`). Set needed or approved \`additionalReviewRounds\`/\`additionalFixRounds\` (0 if excluded). Breakers and Reviewer PASS still apply.`,
    },
  ])(
    "extracts the request from a queued wrapper using $variant across lead headers",
    ({ capRule }) => {
      const instructions = `You are leading an agent team. Use \`eccode.delegate_task\`, never native subagents.
Rules:
1. Fill Turn 1 gaps only. Pass providerInstanceId, model, title, \`target.options\`; skip orchestrator_capabilities. Q&A direct (1 Inspector if needed). Fast path (<=2 files, known 1 root/surface): skip Planner; 1 item -> Coder wait -> Reviewer wait. Else probes/design -> Planner -> Coder -> Reviewer. \`tier: "routine"\` sweeps; \`tier: "complex"\` arch/security/multi-file. Sequential/dirty: \`isolation: "shared"\` + wait (ACP \`timeoutMs <= 150000\`, default 120000); parallel: \`isolation: "worktree"\` + async. waitTimedOut: end turn. Transient disconnect: retry once with same \`clientRequestId\`; recover via \`resumeFromTaskId\`.
2. Read-only \`ec_ws_*\`: Inspector; wait 1, async <=3 disjoint.
3. Uninjected roots: bounded AGENTS/SKILL + ec_lesson_read; name paths.
4. Before build/release: \`ec_build_hint\` per root (\`path\` + read/written \`files\`); wait if not clear.
5. Atomic items: files, acceptanceCriteria, verifyCmd; clean baseSha, 1 active/assignee. \`checklistItemId\` unless Planner creates a multi-item checklist.
6. \`recordToScratchpad\`: {heading,author}, <=64 KiB, <50 lines. Dedupe ec_lesson_add after >1 constraint retry.
7. Overlap probes/planning; defer dependents.
8. Retry Coder verify <3 same errors; >=3 (\`circuitBreakerTripped\`): rollback to baseSha -> Planner revises. Below cap: Route Reviewer FAIL findings back to Coder (\`role: "implementation"\`) instead of editing directly.
   At item cap, never relabel/repurpose/add items to bypass. For advisory-only findings on verified patches, record waivers + rationale in ec_scratchpad.
${capRule}
9. User approval before commit/merge/push/release/irreversible ops. Respect BLOCKED_*.
10. \`handoffTaskIds\` auto-injects summaries; paste missing evidence only, never Coder prose to Reviewer.
11. Coder gets 1 clarification via Orchestrator.
12. Execution loop:
    - Run disjoint slices in parallel. Land verified worktree diffs in parent before dependents/final verify.
    - \`mode: "wait"\`: use \`summary\`, no poll. Async wake: \`task_status\` only without recordToScratchpad or for missing details.
    - Zero-chat/zero-scratchpad Reviewer (\`role: "review"\`): omit recordToScratchpad, pass checklistItemId + \`handoffTaskIds: [coderTaskId]\`; verify via ec_diff + ec_verify. Lead completes items with verificationEvidence only on Reviewer PASS. All items must pass.`;
      const planner = `Reuse Inspector \`handoffTaskIds\` for planning.`;
      const roster =
        'Teammates:\n- Coder (Codex): providerInstanceId "codex", model "gpt-5.4". role "implementation". Use for: scoped edits, debugging, integration and targeted tests.';
      const request = "Fix the parser.\n\nExample:\nUser follow-up request:\nKeep me intact";

      expect(
        initialAgentTeamRequest(
          [instructions, planner, roster, "User request:", request].join("\n\n"),
        ),
      ).toBe(request);
      expect(
        initialAgentTeamRequest(
          [`Custom Lead Header.\n\n${instructions}`, roster, "User request:", request].join("\n\n"),
          { customOrchestratorPrompt: "Custom Lead Header." },
        ),
      ).toBe(request);
      expect(
        initialAgentTeamRequest(
          [
            `Previous Custom Lead Header.\n\n${instructions}`,
            roster,
            "User request:",
            request,
          ].join("\n\n"),
          { hasLaunchAssignments: true },
        ),
      ).toBe(request);
    },
  );

  it.each([
    {
      hasLaunchAssignments: false,
      matchCustom: true,
      customOrchestratorPrompt:
        "You are leading an agent team. Use `eccode.delegate_task`, never native subagents.\nRules:\n1. Custom rule.",
    },
    {
      hasLaunchAssignments: true,
      matchCustom: true,
      customOrchestratorPrompt:
        "You are leading an agent team. Use `eccode.delegate_task`, never native subagents.\nRules:\n1. Custom rule.",
    },
    {
      hasLaunchAssignments: true,
      matchCustom: false,
      customOrchestratorPrompt:
        "You are leading an agent team. Use `eccode.delegate_task`, never native subagents.\nRules:\n1. Custom rule.",
    },
    {
      hasLaunchAssignments: true,
      matchCustom: false,
      customOrchestratorPrompt: "You are leading an agent team.\n\nCustom rule.",
    },
  ])(
    "extracts the request after a custom rules block (assignments: $hasLaunchAssignments, configured: $matchCustom)",
    ({ hasLaunchAssignments, matchCustom, customOrchestratorPrompt }) => {
      const orchestrator: ModelSelection = { instanceId: claudeId, model: "claude-sonnet-4-6" };
      const turn1 = buildAgentTeamLeadPrompt({
        selections: [orchestrator],
        roleAssignments: { orchestrator },
        roles: DEFAULT_AGENT_ROLES.map((role) =>
          role.id === "orchestrator" ? { ...role, prompt: customOrchestratorPrompt } : role,
        ),
        isFollowUp: false,
        providerFor,
      });

      expect(
        initialAgentTeamRequest(`${turn1!.leadPrompt}\n\nShip feature`, {
          hasLaunchAssignments,
          customOrchestratorPrompt: matchCustom ? customOrchestratorPrompt : undefined,
        }),
      ).toBe("Ship feature");
    },
  );

  it.each([false, true])(
    "rejects example rules with launch assignments set to %s",
    (hasLaunchAssignments) => {
      const header =
        "You are leading an agent team. Use `eccode.delegate_task`, never native subagents.\nRules:";
      const rules = Array.from({ length: 12 }, (_, index) => `${index + 1}. Example rule.`);
      const text = `${[header, ...rules].join("\n")}\n\nUser request:\n\nQuoted example`;

      expect(initialAgentTeamRequest(text, { hasLaunchAssignments })).toBeUndefined();
    },
  );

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

    const legacyCompactWithPreviousCapRule = `You are leading an agent team. Use \`eccode.delegate_task\`, never native subagents.
Rules:
1. Fill Turn 1 gaps only. Pass providerInstanceId, model, title, \`target.options\`; skip orchestrator_capabilities. Q&A direct (1 Inspector if needed). Fast path (<=2 files, known 1 root/surface): skip Planner; 1 item -> Coder wait -> Reviewer wait. Else probes/design -> Planner -> Coder -> Reviewer. \`tier: "routine"\` sweeps; \`tier: "complex"\` arch/security/multi-file. Sequential/dirty: \`isolation: "shared"\` + wait (ACP \`timeoutMs <= 150000\`, default 120000); parallel: \`isolation: "worktree"\` + async. waitTimedOut: end turn. Transient disconnect: retry once with same \`clientRequestId\`; recover via \`resumeFromTaskId\`.
2. Read-only \`ec_ws_*\`: Inspector; wait 1, async <=3 disjoint.
3. Uninjected roots: bounded AGENTS/SKILL + ec_lesson_read; name paths.
4. Before build/release: \`ec_build_hint\` per root (\`path\` + read/written \`files\`); wait if not clear.
5. Atomic items: files, acceptanceCriteria, verifyCmd; clean baseSha, 1 active/assignee. \`checklistItemId\` unless Planner creates a multi-item checklist.
6. \`recordToScratchpad\`: {heading,author}, <=64 KiB, <50 lines. Dedupe ec_lesson_add after >1 constraint retry.
7. Overlap probes/planning; defer dependents.
8. Retry Coder verify <3 same errors; >=3 (\`circuitBreakerTripped\`): rollback to baseSha -> Planner revises. Below cap: Route Reviewer FAIL findings back to Coder (\`role: "implementation"\`) instead of editing directly.
   At item cap, never relabel/repurpose/add items to bypass. For advisory-only findings on verified patches, record waivers + rationale in ec_scratchpad.
   On first cap hit with concrete progress without repeating errors, self-extend once. For later extensions or stalled rounds, pause dependents and get explicit user approval (<=6 lines).
   Extend via \`ec_checklist\` (\`action: "extend_cap"\`, original \`checklistItemId\`, \`reason\`). Set needed or approved \`additionalReviewRounds\`/\`additionalFixRounds\` (0 if excluded). Breakers and Reviewer PASS still apply.
9. User approval before commit/merge/push/release/irreversible ops. Respect BLOCKED_*.
10. \`handoffTaskIds\` auto-injects summaries; paste missing evidence only, never Coder prose to Reviewer.
11. Coder gets 1 clarification via Orchestrator.
12. Execution loop:
    - Run disjoint slices in parallel. Land verified worktree diffs in parent before dependents/final verify.
    - \`mode: "wait"\`: use \`summary\`, no poll. Async wake: \`task_status\` only without recordToScratchpad or for missing details.
    - Zero-chat/zero-scratchpad Reviewer (\`role: "review"\`): omit recordToScratchpad, pass checklistItemId + \`handoffTaskIds: [coderTaskId]\`; verify via ec_diff + ec_verify. Lead completes items with verificationEvidence only on Reviewer PASS. All items must pass.

User request:`;
    expect(initialAgentTeamRequest(`${legacyCompactWithPreviousCapRule}\n\n${quotedBody}`)).toBe(
      quotedBody,
    );

    const customTurn1 = buildAgentTeamLeadPrompt({
      selections: [orchestrator, coder],
      roleAssignments: { orchestrator, coder },
      roles: DEFAULT_AGENT_ROLES.map((role) =>
        role.id === "orchestrator" ? { ...role, prompt: "  Custom Lead Header.\n" } : role,
      ),
      isFollowUp: false,
      providerFor,
    });
    expect(
      initialAgentTeamRequest(`${customTurn1!.leadPrompt}\n\nShip feature`, {
        customOrchestratorPrompt: "Custom Lead Header.",
      }),
    ).toBe("Ship feature");
    expect(
      initialAgentTeamRequest(`${customTurn1!.leadPrompt}\n\nShip feature`, {
        hasLaunchAssignments: true,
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
        "Here is an excerpt:\n\nYou are leading an agent team. Use `eccode.delegate_task`, never native subagents.\nRules:\n1. Example rule.\n\nUser request:\nPlain user note",
        { hasLaunchAssignments: true },
      ),
    ).toBeUndefined();
    expect(
      initialAgentTeamRequest(
        "Here is an excerpt:\n\nYou are leading an agent team.\n\nExample instructions.\n\nUser request:\nPlain user note",
        { hasLaunchAssignments: true },
      ),
    ).toBeUndefined();
  });

  it("extracts the request from current and prior prose team lead wrappers (with and without SIM)", () => {
    const orchestrator: ModelSelection = { instanceId: claudeId, model: "claude-sonnet-4-6" };
    const coder: ModelSelection = { instanceId: codexId, model: "gpt-5.4" };
    const request = "Fix the currency formatter.\n\nExample:\nUser request:\nKeep intact";
    const plannerLine = 'Delegate read-only surveys to the assigned Planner with role "planner".';
    const roster =
      'Teammates:\n- Coder (Codex): providerInstanceId "codex", model "gpt-5.4". role "implementation". Use for: scoped edits, debugging, integration and targeted tests.';

    const currentTurn1 = buildAgentTeamLeadPrompt({
      selections: [orchestrator, coder],
      roleAssignments: { orchestrator, coder },
      isFollowUp: false,
      providerFor,
    })!.leadPrompt;
    const currentWithoutSim = currentTurn1.replace(/\n\nSIM memory:[^\n]*/u, "");
    expect(currentWithoutSim).not.toBe(currentTurn1);
    expect(initialAgentTeamRequest(`${currentTurn1}\n\n${request}`)).toBe(request);
    expect(initialAgentTeamRequest(`${currentWithoutSim}\n\n${request}`)).toBe(request);

    const priorStockProse = [
      "You are leading an agent team.",
      "Own delivery through integrated verification. Delegate product and test edits, including small review fixes. Answer direct questions yourself. Use delegate_task for team work. Copy the roster's role, target.providerInstanceId, target.model, target.options and teammateId when supplied. Pass title and checklistItemId as fields. Give each child the goal, root, scope, constraints, acceptance criteria and required evidence.",
      'Use the assigned Planner for missing facts, interaction design, performance investigation and multi-slice plans. Use additional roles only when listed in the roster. For a known small change, use one checklist item, Coder, then Reviewer. Track ownership, files, dependencies, base SHA, verify command and acceptance criteria in ec_checklist. Append shared interfaces and decisions with ec_scratchpad(action:"append"). Assign disjoint files before parallel edits.',
      "Use shared isolation and wait for sequential work. Use worktree isolation and async for independent edits. Follow the delegate's returned next action. Use handoffTaskIds for prior evidence and recordToScratchpad for non-review handoffs. Land verified changes before dependent work. Call ec_build_hint before builds.",
      'Start each independent review with a fresh delegate_task, role "review", the original checklistItemId and coder handoffTaskIds. Omit recordToScratchpad for reviewers. Route FAIL findings to implementation in the owning checkout using isolation "shared" and reuseWorktreeFromTaskId. Re-review the resulting diff.',
      'At a progress-backed cap, use ec_checklist(action:"extend_cap") once with the original item and a reason. Obtain approval for further extensions. Replan repeated failures and preserve item history. Record advisory dispositions in ec_scratchpad. Complete items with verificationEvidence after PASS. Run integrated verification and report results, uncertainty and blockers.',
    ].join("\n\n");
    const olderStockProse = priorStockProse.replace(
      "Use the assigned Planner for missing facts, interaction design, performance investigation and multi-slice plans. Use additional roles only when listed in the roster.",
      "Use Inspector for missing facts, Designer for interaction decisions and Planner for multi-slice work.",
    );
    const oldSim =
      "SIM memory: reuse evidence lessons; log cause/rationale/prediction/observation/model/domain on recurring fixes. Manual global promotion; reviewers/read-only never write memory. Branch isolation: never edit master/main in shared checkouts; use ec/<task> branch + worktree, verify, merge after review.";

    for (const prose of [priorStockProse, olderStockProse]) {
      for (const instructions of [`${prose}\n\n${oldSim}`, prose]) {
        const queued = [instructions, plannerLine, roster, "User request:", request].join("\n\n");
        expect(initialAgentTeamRequest(queued)).toBe(request);
        expect(
          initialAgentTeamRequest(`Custom Lead Header.\n\n${queued}`, {
            hasLaunchAssignments: true,
          }),
        ).toBe(request);
      }
    }
  });

  it("delivers bounded orchestration rules in the active lead prompt while recognizing previous stock wrappers", () => {
    const orchestrator: ModelSelection = { instanceId: claudeId, model: "claude-sonnet-4-6" };
    const planner: ModelSelection = { instanceId: codexId, model: "gpt-6.3-astra" };
    const coder: ModelSelection = { instanceId: geminiId, model: "gemini-4-neon" };
    const reviewer: ModelSelection = { instanceId: claudeId, model: "claude-sonnet-4-6" };
    const leadPrompt = buildAgentTeamLeadPrompt({
      selections: [orchestrator, planner, coder, reviewer],
      roleAssignments: { orchestrator, planner, coder, reviewer },
      roles: DEFAULT_AGENT_ROLES,
      isFollowUp: false,
      providerFor: (instanceId) => ({
        instanceId,
        displayName: instanceId,
        enabled: true,
        isAvailable: true,
        status: "ready",
      }),
    })!.leadPrompt;

    expect(leadPrompt).toMatch(/paths,\s*interfaces,\s*constraints/i);
    expect(leadPrompt).toMatch(/no transcripts/i);
    expect(leadPrompt).toMatch(/<=3 disjoint items/i);
    expect(leadPrompt).toMatch(
      /80% budget \(200,000\/250,000\), 100 tool calls for Coder, or 50 for others, whichever comes first/i,
    );
    expect(leadPrompt).not.toMatch(/\b(?:10|14)\b.*(?:Planner|Coder|Reviewer|tool)/i);
    expect(leadPrompt).toMatch(/never switch providers/i);
    expect(leadPrompt).toMatch(/Trivial fix.*co-located test/i);
    expect(leadPrompt).toMatch(
      /mandatory: shared interface\/security\/auth\/concurrency\/>2 files/i,
    );
    expect(leadPrompt).toMatch(/redact sensitive data/i);

    const roster = leadPrompt.split("\n\nTeammates:\n")[1]?.split("\n\n")[0]?.split("\n") ?? [];
    expect(roster.some((line) => /planner/i.test(line) || line.includes("gpt-6.3-astra"))).toBe(
      false,
    );
    expect(roster.some((line) => /coder/i.test(line) && line.includes("gemini-4-neon"))).toBe(true);
    expect(
      roster.some((line) => /reviewer/i.test(line) && line.includes("claude-sonnet-4-6")),
    ).toBe(true);

    const previous = PREVIOUS_TEAM_ROLE_PROMPTS.orchestrator.replace(
      / Follow the SIM memory and branch-isolation rules\.$/u,
      "",
    );
    const request = "Keep queued request intact.";
    const queued = `You are leading an agent team.\n\n${previous}\n\nUser request:\n${request}`;
    expect(initialAgentTeamRequest(queued)).toBe(request);
  });

  it("reinforces bounded review routing in lead and follow-up prompts and recognizes outgoing lead wrappers", () => {
    const leadPrompt = buildAgentTeamLeadPrompt({
      selections: [
        { instanceId: claudeId, model: "claude-opus-4-6" },
        { instanceId: codexId, model: "gpt-5.4" },
      ],
      roleAssignments: {
        orchestrator: { instanceId: claudeId, model: "claude-opus-4-6" },
        coder: { instanceId: codexId, model: "gpt-5.4" },
        reviewer: { instanceId: claudeId, model: "claude-sonnet-4-6" },
      },
      isFollowUp: false,
      providerFor,
    })!.leadPrompt;

    expect(leadPrompt).toMatch(/proven FAIL blockers/i);
    expect(leadPrompt).toMatch(/unmet original criteria or patch regressions/i);
    expect(leadPrompt).toMatch(/re-review blockers\/fallout only/i);
    expect(leadPrompt).toMatch(/pre-existing defects outside scope and suggestions as ADVISORY/i);
    expect(leadPrompt).toMatch(/without user opt-in/i);

    const followUp = buildAgentTeamLeadPrompt({
      selections: [
        { instanceId: claudeId, model: "claude-opus-4-6" },
        { instanceId: codexId, model: "gpt-5.4" },
      ],
      roleAssignments: {
        orchestrator: { instanceId: claudeId, model: "claude-opus-4-6" },
        coder: { instanceId: codexId, model: "gpt-5.4" },
      },
      isFollowUp: true,
      providerFor,
    })!.leadPrompt;

    expect(followUp).toMatch(/proven blockers/i);
    expect(followUp).toMatch(/unmet original criteria,\s*even if pre-existing/i);
    expect(followUp).toMatch(/pre-existing defects outside the requested fix/i);
    expect(followUp).toMatch(/log dispositions/i);
    expect(followUp).toMatch(/latest Coder `handoffTaskIds`/i);
    expect(followUp).toMatch(/fresh verdict for advisory-only FAIL/i);

    const priorCoder100OrchestratorProse =
      PRE_CODER_100_CALL_TEAM_ROLE_PROMPTS.orchestrator.replace(
        / Follow the SIM memory and branch-isolation rules\.$/u,
        "",
      );
    const outgoingOrchestratorProse = PRE_BOUNDED_REVIEW_TEAM_ROLE_PROMPTS.orchestrator.replace(
      / Follow the SIM memory and branch-isolation rules\.$/u,
      "",
    );
    const simFooter = `SIM memory: reuse evidence lessons; log cause/rationale/prediction/observation/model/domain on recurring fixes. Manual global promotion; reviewers/read-only never write memory. ${BRANCH_WORKTREE_ISOLATION_INSTRUCTIONS}`;
    const request = "Preserve queued request across outgoing lead prompt update.";
    expect(
      initialAgentTeamRequest(
        `You are leading an agent team.\n\n${priorCoder100OrchestratorProse}\n\nUser request:\n${request}`,
      ),
    ).toBe(request);
    expect(
      initialAgentTeamRequest(
        `You are leading an agent team.\n\n${priorCoder100OrchestratorProse}\n\n${simFooter}\n\nUser request:\n${request}`,
      ),
    ).toBe(request);
    expect(
      initialAgentTeamRequest(
        `You are leading an agent team.\n\n${outgoingOrchestratorProse}\n\nUser request:\n${request}`,
      ),
    ).toBe(request);
    expect(
      initialAgentTeamRequest(
        `You are leading an agent team.\n\n${outgoingOrchestratorProse}\n\n${simFooter}\n\nUser request:\n${request}`,
      ),
    ).toBe(request);
  });
});
