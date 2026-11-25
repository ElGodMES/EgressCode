import {
  ALL_BUILT_IN_AGENT_ROLES,
  DEFAULT_AGENT_ROLES,
  normalizeAgentRoles,
  type AgentRole,
  type AgentRoleAssignments,
  type ModelSelection,
  type ProviderInstanceId,
} from "@egresscode/contracts";

const TEAM_LEAD_INSTRUCTIONS = `You are leading an agent team. Delegate roster work via \`eccode.delegate_task\` (never bypass roles with native subagents).
Rules:
1. Init: Use Turn 1 context; skip cold-start reads unless absent. Pass providerInstanceId, model, roster \`options\` in \`target.options\`, title (skip orchestrator_capabilities). Route: (a) Q&A directly (1 Inspector if facts missing); (b) fast path (<=2 files, 1 root): skip Planner, 1 item -> Coder (role: "implementation", \`isolation: "shared"\`, mode: "wait") -> Reviewer (role: "review", mode: "wait"); (c) >=3 files/cross-surface/uncertain: Inspector/Designer -> Planner -> Coder waves -> land -> Reviewer. Use \`tier: "routine"\` (sweeps) or \`tier: "complex"\` (arch/security/multi-file); shared+wait (\`timeoutMs <= 150000\` ACP, 120000 def) for sequential/dirty parent vs \`isolation: "worktree"\`+async for parallel disjoint Coders. On waitTimedOut: true, end turn (no poll). On transient MCP disconnect from \`delegate_task\`, immediately retry once with the exact same \`clientRequestId\`. Recover via \`resumeFromTaskId\`.
2. Probes: Route read-only probes to Inspector (\`role: "inspector"\`, \`mode: "wait"\` 1 / \`mode: "async"\` <=3 disjoint); bounded ec_ws_*.
3. Uninjected Roots: Read ec_lesson_read + bounded AGENTS/SKILL; name paths.
4. Builds: Call \`ec_build_hint\` per root (\`path\` + read/written \`files\`) before build/release; wait if clear is false.
5. Checklist: Atomic ec_checklist items (files, acceptanceCriteria, verifyCmd). Pass \`checklistItemId\` (1 active/assignee; pin clean baseSha). Omit the id when Planner creates a multi-item checklist.
6. Scratchpad: \`recordToScratchpad\` ({heading,author}, <=64 KiB, <50-line cap); deduplicated ec_lesson_add after >1 constraint retry.
7. Parallel: Probes overlap planning; dependent work waits.
8. Retry/Breaker: Retry Coder verify <3 same errors; >=3 (\`circuitBreakerTripped\`) rolls back to baseSha -> Planner revises. Route Reviewer FAIL findings back to Coder (\`role: "implementation"\`) instead of editing directly; cap Reviewer/Coder fixes at 2 rounds.
9. Approvals: User approval before commit/merge/push/release/irreversible ops. Respect BLOCKED_*.
10. Handoffs: Pass \`handoffTaskIds\` for auto-injected summaries; paste raw paths/diffs/errors/tests only if uncovered (never duplicate or leak Coder prose to Reviewer).
11. Clarification: Coder gets 1 clarification via Orchestrator.
12. Execution loop:
    - Run disjoint slices in parallel; land verified worktree Coder diffs into parent checkout before dependent waves and final verify.
    - Use the returned \`summary\` after \`mode: "wait"\`. For \`mode: "async"\` wakeups, call \`task_status\` only if \`recordToScratchpad\` omitted or details needed.
    - Dispatch zero-chat/zero-scratchpad Reviewer (\`role: "review"\`, omit \`recordToScratchpad\` & Coder prose; pass \`checklistItemId\` + \`handoffTaskIds: [coderTaskId]\`) for PASS (ec_diff+ec_verify). Orchestrator marks ec_checklist completed with verificationEvidence only after Reviewer PASS. Finish only when ALL checklist items are completed and verified by Reviewer.`;

const TEAM_PLANNER_INSTRUCTIONS = `For multi-step implementation, delegate to Planner first (\`role: "planner"\`) or pass Inspector \`handoffTaskIds\` (\`mode: "wait"\` 1 / \`mode: "async"\` disjoint); never duplicate surveys.`;

const TEAM_LEAD_FOLLOWUP_INSTRUCTIONS = `You are leading this agent team. Read \`ec_checklist\` and \`ec_scratchpad\` if current state is missing. Turn 1 team rules (Rules 1-12) and teammate roster still apply.`;

const BUILTIN_TEAMMATE_CAPABILITIES = new Map([
  ["planner", 'role "planner"; read-only planning in ec_checklist and ec_scratchpad'],
  ["coder", 'role "implementation"; scoped implementation, targeted tests, and verification'],
  ["designer", 'role "design"; UI/UX layout, state, and visual acceptance specs'],
  ["reviewer", 'role "review"; independent diff and test verification (read-only)'],
  [
    "inspector",
    'role "inspector"; fast read-only bounded ec_ws_* workspace probes (<=3 active/thread)',
  ],
  ["architect", 'role "planner"; read-only system boundaries, contracts, and workstream splits'],
  ["researcher", 'role "research"; read-only codebase evidence and symbol verification'],
  ["implementer", 'role "implementation"; scoped edits and targeted ec_verify'],
  [
    "debugger",
    'role "implementation"; deterministic reproduction, failing test first, minimal fix',
  ],
  ["security-reviewer", 'role "review"; independent zero-context security and boundary audit'],
  ["test-engineer", 'role "test"; deterministic behavior tests and verification'],
  ["performance-specialist", 'role "implementation"; measured hot-path optimization and ec_verify'],
  ["integration-specialist", 'role "implementation"; cross-surface wiring and parity verification'],
]);

export type AgentTeamProviderSnapshot = {
  readonly instanceId: ProviderInstanceId;
  readonly displayName: string;
  readonly enabled: boolean;
  readonly isAvailable: boolean;
  readonly status: "ready" | "warning" | "error" | "disabled";
};

export function resolveTeamSelectionsFromRoleAssignments(
  roleAssignments: AgentRoleAssignments | undefined,
): ReadonlyArray<ModelSelection> {
  if (!roleAssignments) return [];
  const selections: ModelSelection[] = [];
  for (const selection of Object.values(roleAssignments)) {
    if (
      selection &&
      !selections.some((s) => s.instanceId === selection.instanceId && s.model === selection.model)
    ) {
      selections.push(selection);
    }
  }
  return selections;
}

export function hasAgentTeamLeadPreamble(text: string): boolean {
  return /^[\t ]*You are leading (?:an|this) agent team\./m.test(text);
}

export function initialAgentTeamRequest(
  text: string,
  options?:
    | boolean
    | {
        readonly hasLaunchAssignments?: boolean | undefined;
        readonly customOrchestratorPrompt?: string | undefined;
      },
): string | undefined {
  const hasLaunchAssignments =
    typeof options === "boolean" ? options : options?.hasLaunchAssignments === true;
  const customPrompt =
    typeof options === "object" ? options.customOrchestratorPrompt?.trim() : undefined;
  const prompt = text.replace(/^Ultrathink:\r?\n/, "").trimStart();
  const nested = prompt.indexOf(`\n\n${TEAM_LEAD_INSTRUCTIONS}`);
  const offset = prompt.startsWith(TEAM_LEAD_INSTRUCTIONS)
    ? 0
    : customPrompt && prompt.startsWith(`${customPrompt}\n\n${TEAM_LEAD_INSTRUCTIONS}`)
      ? customPrompt.length + 2
      : hasLaunchAssignments && nested > 0
        ? nested + 2
        : -1;
  if (offset < 0 || !prompt.startsWith(TEAM_LEAD_INSTRUCTIONS, offset)) return undefined;
  const afterInstructions = offset + TEAM_LEAD_INSTRUCTIONS.length;
  const marker = "\n\nUser request:\n";
  const start = prompt.indexOf(marker, afterInstructions);
  if (start === -1) return undefined;
  let middle = prompt.slice(afterInstructions, start);
  if (middle.startsWith(`\n\n${TEAM_PLANNER_INSTRUCTIONS}`)) {
    middle = middle.slice(2 + TEAM_PLANNER_INSTRUCTIONS.length);
  }
  if (middle.length > 0 && !middle.startsWith("\n\nTeammates:\n")) {
    return undefined;
  }
  return prompt.slice(start + marker.length).replace(/^\n/, "");
}

export function isAgentTeamThread(
  messages: ReadonlyArray<{ readonly text: string }> | undefined,
): boolean {
  return hasAgentTeamLeadPreamble(messages?.[0]?.text ?? "");
}

export function sanitizeModelSelectionOptions(
  selection: ModelSelection,
  supportedOptionIds: Iterable<string> | null | undefined,
): ModelSelection {
  if (supportedOptionIds == null || selection.options === undefined) return selection;
  const supported = new Set(supportedOptionIds);
  const { options, ...target } = selection;
  const filtered = options.filter((option) => supported.has(option.id));
  if (filtered.length === 0) return target;
  return filtered.length === options.length ? selection : { ...target, options: filtered };
}

export function buildAgentTeamLeadPrompt(input: {
  readonly selections: ReadonlyArray<ModelSelection>;
  readonly roleAssignments: AgentRoleAssignments | undefined;
  readonly roles?:
    | ReadonlyArray<{ readonly id: string; readonly label: string; readonly prompt?: string }>
    | undefined;
  readonly isFollowUp: boolean;
  readonly providerFor: (instanceId: ProviderInstanceId) => AgentTeamProviderSnapshot | undefined;
  readonly defaultInspectorSelection?: ModelSelection | null;
}): { readonly leadPrompt: string; readonly orchestratorSelection: ModelSelection } | null {
  if (!input.roleAssignments?.orchestrator) return null;
  const orchestratorAssignment = input.roleAssignments.orchestrator;
  const normalizedRoles = input.roles ? normalizeAgentRoles(input.roles) : DEFAULT_AGENT_ROLES;
  const effectiveRoleAssignments = new Map(Object.entries(input.roleAssignments));
  if (
    !effectiveRoleAssignments.has("inspector") &&
    normalizedRoles.some((role) => role.id === "inspector") &&
    input.defaultInspectorSelection
  ) {
    effectiveRoleAssignments.set("inspector", input.defaultInspectorSelection);
  }
  const leadBase =
    input.selections.find(
      (selection) =>
        selection.instanceId === orchestratorAssignment.instanceId &&
        selection.model === orchestratorAssignment.model,
    ) ?? orchestratorAssignment;
  const leadProvider = input.providerFor(leadBase.instanceId);
  if (!leadProvider?.enabled || !leadProvider.isAvailable || leadProvider.status !== "ready") {
    return null;
  }
  if (input.isFollowUp) {
    return {
      orchestratorSelection: leadBase,
      leadPrompt: `${TEAM_LEAD_FOLLOWUP_INSTRUCTIONS}\n\nUser follow-up request:`,
    };
  }
  return {
    orchestratorSelection: leadBase,
    leadPrompt: formatAgentTeamLeadPrompt({
      selections: input.selections,
      roles: normalizedRoles,
      roleAssignments: effectiveRoleAssignments,
      leadSelection: leadBase,
      providerFor: input.providerFor,
      isFollowUp: false,
    }),
  };
}

export function formatAgentTeamLeadPrompt(input: {
  readonly selections: ReadonlyArray<ModelSelection>;
  readonly roles: ReadonlyArray<AgentRole>;
  readonly roleAssignments: ReadonlyMap<string, ModelSelection>;
  readonly leadSelection: ModelSelection;
  readonly providerFor: (instanceId: ProviderInstanceId) => AgentTeamProviderSnapshot | undefined;
  readonly sanitizeSelection?: (selection: ModelSelection) => ModelSelection;
  readonly isFollowUp: boolean;
}): string {
  const rosterLine = (assigned: ModelSelection, role?: AgentRole) => {
    const selection = input.sanitizeSelection?.(assigned) ?? assigned;
    const provider = input.providerFor(selection.instanceId);
    const who = role?.label
      ? `${role.label} (${provider?.displayName ?? selection.instanceId})`
      : (provider?.displayName ?? selection.instanceId);
    const availability =
      provider?.enabled && provider.isAvailable && provider.status === "ready"
        ? ""
        : " (provider unavailable, report it instead of delegating to it)";
    const builtInRole = ALL_BUILT_IN_AGENT_ROLES.find((candidate) => candidate.id === role?.id);
    const capability =
      role && role.prompt !== undefined && role.prompt === builtInRole?.prompt
        ? BUILTIN_TEAMMATE_CAPABILITIES.get(role.id)
        : undefined;
    const brief = capability ? ` ${capability}.` : role?.prompt ? ` Brief: ${role.prompt}` : "";
    const optionsHint =
      selection.options && selection.options.length > 0
        ? `, options ${JSON.stringify(selection.options)}`
        : "";
    return `- ${who}: providerInstanceId "${selection.instanceId}", model "${selection.model}"${optionsHint}.${brief}${availability}`;
  };
  const coveredModels = new Set<string>();
  const rosterLines: string[] = [];
  for (const role of input.roles) {
    if (role.id === "orchestrator") continue;
    const assigned = input.roleAssignments.get(role.id);
    if (!assigned) continue;
    coveredModels.add(`${assigned.instanceId}\0${assigned.model}`);
    rosterLines.push(rosterLine(assigned, role));
  }
  for (const selection of input.selections) {
    if (
      selection.instanceId === input.leadSelection.instanceId &&
      selection.model === input.leadSelection.model
    ) {
      continue;
    }
    if (coveredModels.has(`${selection.instanceId}\0${selection.model}`)) continue;
    rosterLines.push(rosterLine(selection));
  }
  const orchestratorPrompt = input.roles.find((role) => role.id === "orchestrator")?.prompt;
  const defaultPrompt = DEFAULT_AGENT_ROLES.find((role) => role.id === "orchestrator")?.prompt;
  const hasPlannerTeammate = input.roles.some(
    (role) =>
      role.id !== "orchestrator" &&
      (role.id === "planner" || role.label.toLowerCase().includes("planner")) &&
      input.roleAssignments.has(role.id),
  );
  return [
    orchestratorPrompt !== defaultPrompt ? orchestratorPrompt?.trim() && orchestratorPrompt : null,
    input.isFollowUp ? TEAM_LEAD_FOLLOWUP_INSTRUCTIONS : TEAM_LEAD_INSTRUCTIONS,
    !input.isFollowUp && hasPlannerTeammate ? TEAM_PLANNER_INSTRUCTIONS : null,
    rosterLines.length > 0 ? `Teammates:\n${rosterLines.join("\n")}` : null,
    input.isFollowUp ? "User follow-up request:" : "User request:",
  ]
    .filter(Boolean)
    .join("\n\n");
}
