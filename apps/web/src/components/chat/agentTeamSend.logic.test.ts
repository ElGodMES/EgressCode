import { describe, expect, it } from "vite-plus/test";
import { createModelSelection } from "@egresscode/shared/model";
import { ProviderDriverKind, ProviderInstanceId } from "@egresscode/contracts";
import {
  ALL_BUILT_IN_AGENT_ROLES,
  DEFAULT_AGENT_ROLES,
  normalizeAgentRoles,
} from "@egresscode/contracts/settings";
import {
  agentTeamSendBlockReason,
  buildAgentTeamSendPlan,
  isAgentTeamThread,
  resolveAgentTeamSend,
  resolveDefaultInspectorSelection,
  resolveTeamSelectionsFromRoleAssignments,
} from "./chatViewSend";
import type { ProviderInstanceEntry } from "../../providerInstances";

const claudeInstanceId = ProviderInstanceId.make("claude-inst");
const codexInstanceId = ProviderInstanceId.make("codex-inst");
const reviewerInstanceId = ProviderInstanceId.make("reviewer-inst");

const reasoningCapabilities = {
  optionDescriptors: [
    {
      id: "reasoningEffort",
      label: "Reasoning effort",
      type: "select" as const,
      options: [
        { id: "low", label: "Low" },
        { id: "medium", label: "Medium" },
        { id: "high", label: "High" },
      ],
    },
  ],
};

const mockEntries: ReadonlyArray<ProviderInstanceEntry> = [
  {
    instanceId: claudeInstanceId,
    displayName: "Claude",
    driverKind: ProviderDriverKind.make("claude"),
    enabled: true,
    isAvailable: true,
    installed: true,
    isDefault: false,
    status: "ready",
    models: [
      {
        slug: "claude-3-7-sonnet",
        name: "Sonnet 3.7",
        isCustom: false,
        capabilities: reasoningCapabilities,
      },
    ],
    snapshot: null as never,
  },
  {
    instanceId: codexInstanceId,
    displayName: "Codex",
    driverKind: ProviderDriverKind.make("codex"),
    enabled: true,
    isAvailable: true,
    installed: true,
    isDefault: false,
    status: "ready",
    models: [
      { slug: "gpt-4o", name: "GPT-4o", isCustom: false, capabilities: reasoningCapabilities },
    ],
    snapshot: null as never,
  },
  {
    instanceId: reviewerInstanceId,
    displayName: "Reviewer Prov",
    driverKind: ProviderDriverKind.make("codex"),
    enabled: true,
    isAvailable: true,
    installed: true,
    isDefault: false,
    status: "ready",
    models: [
      { slug: "o3-mini", name: "o3 Mini", isCustom: false, capabilities: reasoningCapabilities },
    ],
    snapshot: null as never,
  },
];

const mockSelections = [
  createModelSelection(claudeInstanceId, "claude-3-7-sonnet"),
  createModelSelection(codexInstanceId, "gpt-4o"),
  createModelSelection(reviewerInstanceId, "o3-mini"),
];

const mockRoles = [
  { id: "orchestrator", label: "Orchestrator", prompt: "Orchestrator brief" },
  { id: "planner", label: "Planner", prompt: "Planner brief" },
  { id: "coder", label: "Coder", prompt: "Coder brief" },
  { id: "reviewer", label: "Reviewer", prompt: "Reviewer brief" },
];

const mockAssignments = new Map([
  ["orchestrator", mockSelections[0]!],
  ["coder", mockSelections[1]!],
  ["reviewer", mockSelections[2]!],
]);

const mockAssignmentRecord = {
  orchestrator: mockSelections[0]!,
  coder: mockSelections[1]!,
  reviewer: mockSelections[2]!,
};

describe("Agent Team Send Plan", () => {
  it("builds initial team plan with lead instructions, roster, and continuous execution rules", () => {
    const plan = buildAgentTeamSendPlan({
      selections: mockSelections,
      providerInstanceEntries: mockEntries,
      messageText: "Build the auth system",
      roleAssignments: mockAssignments,
      roles: mockRoles,
    });

    expect(plan).not.toBeNull();
    expect(plan?.selection.instanceId).toBe(claudeInstanceId);
    expect(plan?.leadPrompt).toContain("Orchestrator brief\n\nYou are leading an agent team.");
    expect(plan?.leadPrompt).toContain("Own delivery through integrated verification.");
    expect(isAgentTeamThread([{ text: plan!.leadPrompt }])).toBe(true);
    expect(plan?.leadPrompt).toContain(
      '- Coder (Codex): providerInstanceId "codex-inst", model "gpt-4o". role "implementation". Use for: scoped edits, debugging, integration and targeted tests.',
    );
    expect(plan?.leadPrompt).toContain(
      '- Reviewer (Reviewer Prov): providerInstanceId "reviewer-inst", model "o3-mini". role "review". Use for: independent read-only verification and security review.',
    );
    expect(plan?.leadPrompt).not.toContain("Brief:");
    expect(plan?.leadPrompt).not.toContain("Coder brief");
    expect(plan?.leadPrompt).not.toContain("Reviewer brief");
    expect(plan?.leadPrompt).toContain("User request:");
  });

  it("includes the current roster without repeating the initial rules on follow-ups", () => {
    const plan = buildAgentTeamSendPlan({
      selections: mockSelections,
      providerInstanceEntries: mockEntries,
      messageText: "Now add unit tests for login",
      roleAssignments: mockAssignments,
      roles: mockRoles,
      isFollowUp: true,
    });

    expect(plan).not.toBeNull();
    expect(plan?.selection.instanceId).toBe(claudeInstanceId);
    expect(plan?.leadPrompt).toContain("You are leading this agent team.");
    expect(plan?.leadPrompt).toContain(
      "Read `ec_checklist` and `ec_scratchpad` if current state is missing",
    );
    expect(plan?.leadPrompt).toContain("Turn 1 team instructions and teammate roster still apply.");
    expect(plan?.leadPrompt).toContain("User follow-up request:");
    expect(plan?.leadPrompt).toContain("Teammates:");
    expect(plan?.leadPrompt).toContain("Orchestrator brief");
    expect(plan?.leadPrompt).not.toContain("You are leading an agent team.");
    expect(plan?.leadPrompt).not.toContain("Own delivery through integrated verification.");
    expect(plan?.leadPrompt).not.toContain("Rules 1-12");
    expect(plan?.leadPrompt).not.toContain("1. Tools & Init");
    expect(plan?.leadPrompt).not.toContain("Execution loop");
    expect(plan?.leadPrompt).not.toContain("Lesson & Skills:");
    expect(plan?.leadPrompt).not.toContain("Build Coordination:");
  });

  it("verifies Coder and Inspector default roles and resolves Flash-tier Inspector with low effort", () => {
    const coder = ALL_BUILT_IN_AGENT_ROLES.find((role) => role.id === "coder");
    expect(coder).toBeDefined();
    expect(coder?.label).toBe("Coder");
    expect(coder?.prompt).toMatch(/Implement the assigned ec_checklist item/i);
    expect(coder?.prompt).toMatch(/owned scope/i);
    expect(coder?.prompt).toMatch(
      /request lead approval with path \+ reason before touching unlisted files/i,
    );
    expect(coder?.prompt).toMatch(/Work directly on main\/current branch unless isolated/i);
    for (const tool of [
      "ec_ws_search",
      "ec_ws_symbols",
      "ec_ws_read",
      "ec_ws_replace",
      "ec_verify",
      "ec_verify_diff",
      "ec_diff",
      "ec_build_hint",
    ] as const) {
      expect(coder?.prompt).toContain(tool);
    }
    const inspector = ALL_BUILT_IN_AGENT_ROLES.find((role) => role.id === "inspector");
    expect(inspector).toBeDefined();
    expect(inspector?.label).toBe("Inspector");
    expect(inspector?.prompt).toContain("read-only");
    for (const tool of [
      "ec_ws_map",
      "ec_ws_search",
      "ec_ws_symbols",
      "ec_ws_read",
      "ec_ws_recent",
    ] as const) {
      expect(inspector?.prompt).toContain(tool);
    }

    const defaultInspector = resolveDefaultInspectorSelection(mockEntries);
    expect(defaultInspector).toEqual({
      instanceId: reviewerInstanceId,
      model: "o3-mini",
      options: [{ id: "reasoningEffort", value: "low" }],
    });
  });

  it("lists Inspector in the roster with an explicit providerInstanceId, model, and effort options", () => {
    const legacyRoles = [
      ...DEFAULT_AGENT_ROLES,
      ALL_BUILT_IN_AGENT_ROLES.find(({ id }) => id === "inspector")!,
    ];
    const plan = buildAgentTeamSendPlan({
      selections: mockSelections,
      providerInstanceEntries: mockEntries,
      messageText: "Survey the codebase",
      roleAssignments: mockAssignments,
      roles: legacyRoles,
    });
    expect(plan?.leadPrompt).toContain(
      '- Inspector (Reviewer Prov): providerInstanceId "reviewer-inst", model "o3-mini", options [{"id":"reasoningEffort","value":"low"}]',
    );

    // An explicit inspector assignment wins over the auto-resolved default.
    const explicitPlan = buildAgentTeamSendPlan({
      selections: mockSelections,
      providerInstanceEntries: mockEntries,
      messageText: "Survey the codebase",
      roleAssignments: new Map([...mockAssignments, ["inspector", mockSelections[1]!]]),
      roles: DEFAULT_AGENT_ROLES,
    });
    expect(explicitPlan?.leadPrompt).toContain(
      '- Inspector (Codex): providerInstanceId "codex-inst", model "gpt-4o"',
    );
    expect(explicitPlan?.leadPrompt).not.toContain("- Inspector (Reviewer Prov)");
  });

  it("lists effort options for every role, not only the orchestrator", () => {
    const coder = createModelSelection(codexInstanceId, "gpt-4o", [
      { id: "reasoningEffort", value: "high" },
    ]);
    const reviewer = createModelSelection(reviewerInstanceId, "o3-mini", [
      { id: "reasoningEffort", value: "medium" },
    ]);
    const plan = buildAgentTeamSendPlan({
      selections: [mockSelections[0]!, coder, reviewer],
      providerInstanceEntries: mockEntries,
      messageText: "Build it",
      roleAssignments: new Map([
        ["orchestrator", mockSelections[0]!],
        ["coder", coder],
        ["reviewer", reviewer],
      ]),
      roles: mockRoles,
    });
    expect(plan?.leadPrompt).toContain(
      'Coder (Codex): providerInstanceId "codex-inst", model "gpt-4o", options [{"id":"reasoningEffort","value":"high"}]',
    );
    expect(plan?.leadPrompt).toContain(
      'Reviewer (Reviewer Prov): providerInstanceId "reviewer-inst", model "o3-mini", options [{"id":"reasoningEffort","value":"medium"}]',
    );
    expect(plan?.leadPrompt).toMatch(
      /Copy the roster's role, target\.providerInstanceId, target\.model, target\.options and teammateId verbatim/i,
    );
    expect(plan?.leadPrompt).toMatch(/honor explicit choices and never switch providers/i);
  });

  it("keeps each role's effort when roles share a model, including the orchestrator's", () => {
    const coderOnLeadModel = createModelSelection(claudeInstanceId, "claude-3-7-sonnet", [
      { id: "reasoningEffort", value: "low" },
    ]);
    const reviewerOnCoderModel = createModelSelection(codexInstanceId, "gpt-4o", [
      { id: "reasoningEffort", value: "medium" },
    ]);
    const coder = createModelSelection(codexInstanceId, "gpt-4o", [
      { id: "reasoningEffort", value: "high" },
    ]);
    const plan = buildAgentTeamSendPlan({
      selections: [mockSelections[0]!, coder],
      providerInstanceEntries: mockEntries,
      messageText: "Build it",
      roleAssignments: new Map([
        ["orchestrator", mockSelections[0]!],
        ["coder", coderOnLeadModel],
        ["reviewer", reviewerOnCoderModel],
      ]),
      roles: mockRoles,
    });
    expect(plan?.leadPrompt).toContain(
      'Coder (Claude): providerInstanceId "claude-inst", model "claude-3-7-sonnet", options [{"id":"reasoningEffort","value":"low"}]',
    );
    expect(plan?.leadPrompt).toContain(
      'Reviewer (Codex): providerInstanceId "codex-inst", model "gpt-4o", options [{"id":"reasoningEffort","value":"medium"}]',
    );
    expect(plan?.leadPrompt).not.toContain('"reasoningEffort","value":"high"');
  });

  it("preserves Reviewer and teammate ACP options when optionDescriptors is undefined or empty while stripping stale non-ACP empty-descriptor options", () => {
    const acpUndefinedId = ProviderInstanceId.make("acp-undef-inst");
    const acpEmptyId = ProviderInstanceId.make("acp-empty-inst");
    const acpRegistryEmptyId = ProviderInstanceId.make("acp-registry-empty-inst");
    const acpTypedId = ProviderInstanceId.make("acp-typed-inst");
    const codexUndefinedId = ProviderInstanceId.make("codex-undef-inst");
    const codexEmptyId = ProviderInstanceId.make("codex-empty-inst");

    const entries: ReadonlyArray<ProviderInstanceEntry> = [
      mockEntries[0]!,
      {
        instanceId: acpUndefinedId,
        displayName: "ACP Undef",
        driverKind: ProviderDriverKind.make("acp"),
        enabled: true,
        isAvailable: true,
        installed: true,
        isDefault: false,
        status: "ready",
        models: [
          { slug: "devin-default", name: "Devin Default", isCustom: false, capabilities: {} },
        ],
        snapshot: null as never,
      },
      {
        instanceId: acpEmptyId,
        displayName: "ACP Empty",
        driverKind: ProviderDriverKind.make("acp"),
        enabled: true,
        isAvailable: true,
        installed: true,
        isDefault: false,
        status: "ready",
        models: [
          {
            slug: "devin-smart",
            name: "Devin Smart",
            isCustom: false,
            capabilities: { optionDescriptors: [] },
          },
        ],
        snapshot: null as never,
      },
      {
        instanceId: acpRegistryEmptyId,
        displayName: "Devin",
        driverKind: ProviderDriverKind.make("acpRegistry"),
        enabled: true,
        isAvailable: true,
        installed: true,
        isDefault: false,
        status: "ready",
        models: [
          {
            slug: "default",
            name: "Default",
            isCustom: false,
            capabilities: { optionDescriptors: [] },
          },
        ],
        snapshot: null as never,
      },
      {
        instanceId: acpTypedId,
        displayName: "ACP Typed",
        driverKind: ProviderDriverKind.make("acp"),
        enabled: true,
        isAvailable: true,
        installed: true,
        isDefault: false,
        status: "ready",
        models: [
          {
            slug: "devin-typed",
            name: "Devin Typed",
            isCustom: false,
            capabilities: {
              optionDescriptors: [
                {
                  id: "mode",
                  label: "Mode",
                  type: "select",
                  options: [{ id: "smart", label: "Smart" }],
                },
              ],
            },
          },
        ],
        snapshot: null as never,
      },
      {
        instanceId: codexUndefinedId,
        displayName: "Codex Undef",
        driverKind: ProviderDriverKind.make("codex"),
        enabled: true,
        isAvailable: true,
        installed: true,
        isDefault: false,
        status: "ready",
        models: [{ slug: "gpt-5-undef", name: "GPT-5 Undef", isCustom: false, capabilities: null }],
        snapshot: null as never,
      },
      {
        instanceId: codexEmptyId,
        displayName: "Codex Empty",
        driverKind: ProviderDriverKind.make("codex"),
        enabled: true,
        isAvailable: true,
        installed: true,
        isDefault: false,
        status: "ready",
        models: [
          {
            slug: "gpt-5-static",
            name: "GPT-5 Static",
            isCustom: false,
            capabilities: { optionDescriptors: [] },
          },
        ],
        snapshot: null as never,
      },
    ];

    const reviewerAcpUndef = createModelSelection(acpUndefinedId, "devin-default", [
      { id: "mode", value: "smart" },
    ]);
    const coderAcpEmpty = createModelSelection(acpEmptyId, "devin-smart", [
      { id: "mode", value: "smart" },
    ]);
    const architectAcpRegistryEmpty = createModelSelection(acpRegistryEmptyId, "default", [
      { id: "mode", value: "smart" },
    ]);
    const designerAcpTyped = createModelSelection(acpTypedId, "devin-typed", [
      { id: "mode", value: "smart" },
      { id: "stale", value: "drop-me" },
    ]);
    const inspectorCodexUndef = createModelSelection(codexUndefinedId, "gpt-5-undef", [
      { id: "reasoningEffort", value: "low" },
    ]);
    const extraCodexEmpty = createModelSelection(codexEmptyId, "gpt-5-static", [
      { id: "staleOption", value: "drop-me" },
    ]);

    const plan = buildAgentTeamSendPlan({
      selections: [
        mockSelections[0]!,
        architectAcpRegistryEmpty,
        coderAcpEmpty,
        designerAcpTyped,
        reviewerAcpUndef,
        inspectorCodexUndef,
        extraCodexEmpty,
      ],
      providerInstanceEntries: entries,
      messageText: "Review the PR",
      roleAssignments: new Map([
        ["orchestrator", mockSelections[0]!],
        ["architect", architectAcpRegistryEmpty],
        ["coder", coderAcpEmpty],
        ["designer", designerAcpTyped],
        ["reviewer", reviewerAcpUndef],
        ["inspector", inspectorCodexUndef],
      ]),
      roles: DEFAULT_AGENT_ROLES,
    });

    expect(plan).not.toBeNull();
    expect(plan?.leadPrompt).toContain(
      '- Reviewer (ACP Undef): providerInstanceId "acp-undef-inst", model "devin-default", options [{"id":"mode","value":"smart"}].',
    );
    expect(plan?.leadPrompt).toContain(
      '- Coder (ACP Empty): providerInstanceId "acp-empty-inst", model "devin-smart", options [{"id":"mode","value":"smart"}].',
    );
    expect(plan?.leadPrompt).toContain(
      '- Architect (Devin): providerInstanceId "acp-registry-empty-inst", model "default", options [{"id":"mode","value":"smart"}].',
    );
    expect(plan?.leadPrompt).toContain(
      '- Designer (ACP Typed): providerInstanceId "acp-typed-inst", model "devin-typed", options [{"id":"mode","value":"smart"}].',
    );
    expect(plan?.leadPrompt).toContain(
      '- Inspector (Codex Undef): providerInstanceId "codex-undef-inst", model "gpt-5-undef", options [{"id":"reasoningEffort","value":"low"}].',
    );
    expect(plan?.leadPrompt).toContain(
      '- Teammate (Codex Empty): providerInstanceId "codex-empty-inst", model "gpt-5-static". role "general". Use for: general support.',
    );
    expect(plan?.leadPrompt).not.toContain("staleOption");
    expect(plan?.leadPrompt).not.toContain("drop-me");
  });

  it("omits legacy Planner routing and roster entries while keeping direct Orchestrator planning", () => {
    const plan = buildAgentTeamSendPlan({
      selections: [mockSelections[0]!, mockSelections[1]!],
      providerInstanceEntries: mockEntries,
      messageText: "Check the folder layout",
      roleAssignments: new Map([
        ["orchestrator", mockSelections[0]!],
        ["planner", mockSelections[1]!],
      ]),
      roles: DEFAULT_AGENT_ROLES,
    });
    expect(plan?.leadPrompt).toMatch(
      /Multi-slice or unknown scope.*plan directly with bounded ec_ws_\* reads \(<=3 disjoint items\)/i,
    );
    expect(plan?.leadPrompt).not.toContain("1 upfront Planner pass");
    expect(plan?.leadPrompt).not.toContain('role "inspector".');
    expect(plan?.leadPrompt).not.toContain(
      'Delegate read-only surveys to the assigned Planner with role "planner".',
    );
    expect(plan?.leadPrompt).not.toContain("Teammates:");
    expect(plan?.leadPrompt).not.toContain("- Planner (");
    expect(plan?.leadPrompt).not.toContain("- Teammate (");
  });

  it("syncs known legacy prompts without appending Inspector", () => {
    const legacyRoles = [
      {
        id: "orchestrator",
        label: "Orchestrator",
        prompt:
          "Own the user’s outcome through verification. Give each teammate a self-contained brief with the relevant workspace root, user constraints, expected deliverable, and how success will be checked. Include applicable project instructions and skill names or paths. Assign one writer per overlapping set of files. Have the Reviewer inspect the finished change and its verification evidence. Resolve material findings and report what was verified, what remains uncertain, and any decision the user needs to make.",
      },
      {
        id: "planner",
        label: "Planner",
        prompt:
          "Inspect the relevant workspace instructions and existing behavior before planning. Define success in terms the user can observe. Return the smallest ordered plan that achieves it, with an owner, workspace root, dependencies, and a concrete verification method for each deliverable. Identify applicable skills and flag assumptions that would materially change the solution. Keep the plan proportional to the task.",
      },
      {
        id: "coder",
        label: "Coder",
        prompt:
          "Implement the requested behavior through the entry point the user actually uses. Read the target root’s project instructions and applicable skills. Follow existing patterns, preserve relevant compatibility, and keep edits within the assigned scope. Reproduce a reported bug when feasible, then verify the fix using the project’s prescribed commands. Return the changed files, checks run, results, and any behavior you could not exercise.",
      },
      {
        id: "designer",
        label: "Designer",
        prompt:
          "Start from the user’s task and inspect the existing interface when available. Give the Coder concrete guidance on interaction, layout, and relevant loading, empty, error, keyboard, and focus states. Identify what should be preserved. Give observable acceptance criteria. When a running build or screenshots are available, check the implemented flow against those criteria.",
      },
      {
        id: "reviewer",
        label: "Reviewer",
        prompt:
          "Independently compare the actual diff and resulting behavior with the original request, project rules, and acceptance criteria. Trace the affected user flow and inspect the verification evidence. Lead with concrete findings, ordered by impact. For each, identify the location, triggering condition, user consequence, and how to verify a fix. If you find no material issue, say so and identify any important behavior that remains unverified.",
      },
    ];
    const normalized = normalizeAgentRoles(legacyRoles);
    expect(normalized).toHaveLength(5);
    expect(normalized.map((r) => r.id)).toEqual([
      "orchestrator",
      "planner",
      "coder",
      "designer",
      "reviewer",
    ]);
    for (const role of normalized) {
      const expected = ALL_BUILT_IN_AGENT_ROLES.find((d) => d.id === role.id);
      expect(role.prompt).toBe(expected?.prompt);
    }
    const plan = buildAgentTeamSendPlan({
      selections: mockSelections,
      providerInstanceEntries: mockEntries,
      messageText: "Find the changed contracts",
      roleAssignments: mockAssignments,
      roles: legacyRoles,
    });
    expect(plan?.leadPrompt.startsWith("You are leading an agent team.")).toBe(true);
    expect(plan?.leadPrompt).not.toContain("Brief:");
  });

  it("identifies agent team threads from messages", () => {
    expect(
      isAgentTeamThread([
        { text: "Orchestrator\n\nYou are leading an agent team. Your job is to orchestrate..." },
      ]),
    ).toBe(true);

    expect(
      isAgentTeamThread([
        { text: "Orchestrator\n\nYou are leading this agent team. Drive this follow-up..." },
      ]),
    ).toBe(true);

    expect(isAgentTeamThread([{ text: "Can you help me fix a bug in auth.ts?" }])).toBe(false);

    expect(isAgentTeamThread([])).toBe(false);
    expect(isAgentTeamThread(undefined)).toBe(false);
  });

  it("omits the built-in orchestrator preamble and renders compact default teammate descriptions", () => {
    const plan = buildAgentTeamSendPlan({
      selections: mockSelections,
      providerInstanceEntries: mockEntries,
      messageText: "Find where auth is validated",
      roleAssignments: mockAssignments,
      roles: DEFAULT_AGENT_ROLES,
    });
    expect(
      plan?.leadPrompt.startsWith(
        "You are leading an agent team.\n\nOwn delivery through integrated verification.",
      ),
    ).toBe(true);
    expect(plan?.leadPrompt.split("Own delivery through integrated verification.")).toHaveLength(2);
    expect(isAgentTeamThread([{ text: plan!.leadPrompt }])).toBe(true);
    expect(plan?.leadPrompt).toContain(
      'role "implementation". Use for: scoped edits, debugging, integration and targeted tests.',
    );
    expect(plan?.leadPrompt).toContain(
      'role "review". Use for: independent read-only verification and security review.',
    );
    expect(plan?.leadPrompt).not.toContain("Brief:");
    expect(plan?.leadPrompt).toMatch(/Complete with verificationEvidence after PASS/i);
  });

  it("resolves team selections from role assignments", () => {
    const selections = resolveTeamSelectionsFromRoleAssignments({
      orchestrator: mockSelections[0]!,
      coder: mockSelections[1]!,
      reviewer: mockSelections[2]!,
    });

    expect(selections).toHaveLength(3);
    expect(selections[0]?.instanceId).toBe(claudeInstanceId);
    expect(selections[1]?.instanceId).toBe(codexInstanceId);
    expect(selections[2]?.instanceId).toBe(reviewerInstanceId);
  });

  it("builds the initial orchestrator plan from the role roster when sendToTeam opts in", () => {
    const resolution = resolveAgentTeamSend({
      sendToTeam: true,
      sendWithoutTeam: false,
      isExistingTeam: false,
      multipleModelSelections: null,
      roleAssignments: mockAssignmentRecord,
      roles: mockRoles,
      providerInstanceEntries: mockEntries,
      messageText: "Build the auth system",
    });

    expect(resolution.kind).toBe("team");
    if (resolution.kind !== "team") return;
    expect(resolution.plan.selection.instanceId).toBe(claudeInstanceId);
    expect(resolution.plan.leadPrompt).toContain("You are leading an agent team");
    expect(resolution.plan.leadPrompt).toContain("Teammates:");
    expect(resolution.plan.leadPrompt).toContain("User request:");
    expect(resolution.selections).toHaveLength(3);
  });

  it("uses the current settings for the dispatched lead and roster on an existing team thread", () => {
    const input = {
      sendToTeam: false,
      sendWithoutTeam: false,
      isExistingTeam: true,
      multipleModelSelections: null,
      roleAssignments: mockAssignmentRecord,
      roles: mockRoles,
      providerInstanceEntries: mockEntries,
      messageText: "Now add unit tests for login",
    };
    const previous = resolveAgentTeamSend(input);
    const next = resolveAgentTeamSend({
      ...input,
      composerSelection: mockSelections[0]!,
      roleAssignments: {
        orchestrator: createModelSelection(codexInstanceId, "gpt-4o", [
          { id: "reasoningEffort", value: "high" },
          { id: "unsupported_opt", value: "stale" },
        ]),
        coder: createModelSelection(reviewerInstanceId, "o3-mini", [
          { id: "foreign", value: true },
        ]),
      },
      roles: [{ id: "coder", label: "Implementer", prompt: "Updated brief" }],
    });

    expect(previous.kind).toBe("team");
    expect(next.kind).toBe("team");
    if (previous.kind !== "team" || next.kind !== "team") return;
    expect(previous.plan.selection).toEqual(mockSelections[0]);
    expect(next.plan.selection).toEqual(
      createModelSelection(codexInstanceId, "gpt-4o", [{ id: "reasoningEffort", value: "high" }]),
    );
    expect(next.plan.leadPrompt).toContain("User follow-up request:");
    expect(next.plan.leadPrompt).toContain(
      '- Implementer (Reviewer Prov): providerInstanceId "reviewer-inst", model "o3-mini". role "implementation". Use for: scoped edits, debugging, integration and targeted tests.',
    );
    expect(next.plan.leadPrompt).not.toContain("Updated brief");
    expect(next.plan.leadPrompt).not.toContain("Brief:");
    expect(next.plan.leadPrompt).not.toContain("foreign");
    expect(next.plan.leadPrompt).not.toContain("unsupported_opt");
  });

  it("treats sendToTeam on an existing team thread as an ordinary follow-up", () => {
    const resolution = resolveAgentTeamSend({
      sendToTeam: true,
      sendWithoutTeam: false,
      isExistingTeam: true,
      multipleModelSelections: null,
      roleAssignments: mockAssignmentRecord,
      roles: mockRoles,
      providerInstanceEntries: mockEntries,
      messageText: "Keep going",
    });

    expect(resolution.kind).toBe("team");
    if (resolution.kind !== "team") return;
    expect(resolution.plan.leadPrompt).toContain("You are leading this agent team.");
    expect(resolution.plan.leadPrompt).toContain("User follow-up request:");
  });

  it("explains why a team send is unavailable", () => {
    expect(
      agentTeamSendBlockReason({
        selections: mockSelections,
        roleAssignments: { coder: mockSelections[1]!, reviewer: mockSelections[2]! },
        providerInstanceEntries: mockEntries,
      }),
    ).toBe("no-orchestrator");

    expect(
      agentTeamSendBlockReason({
        selections: [mockSelections[0]!],
        roleAssignments: { orchestrator: mockSelections[0]! },
        providerInstanceEntries: mockEntries,
      }),
    ).toBe("too-few-models");

    const orchestratorDisabled = mockEntries.map((entry) =>
      entry.instanceId === claudeInstanceId ? { ...entry, enabled: false } : entry,
    );
    expect(
      agentTeamSendBlockReason({
        selections: mockSelections,
        roleAssignments: mockAssignmentRecord,
        providerInstanceEntries: orchestratorDisabled,
      }),
    ).toBe("orchestrator-unavailable");

    expect(
      agentTeamSendBlockReason({
        selections: mockSelections,
        roleAssignments: mockAssignmentRecord,
        providerInstanceEntries: mockEntries,
      }),
    ).toBeNull();
  });
});
