import {
  DEFAULT_AGENT_ROLES,
  normalizeAgentRoles,
  type AgentRole,
  type AgentRoleAssignments,
  type ModelSelection,
  type ProviderInstanceId,
} from "@egresscode/contracts";

const TEAM_LEAD_INSTRUCTIONS = `You are leading an agent team. Drive the work through verification.
Rules:
1. Tools & Init: Use Turn 1 <preinjected_workspace_context> and <preinjected_team_state> to skip cold-start \`ec_scratchpad\`/\`ec_checklist\`/\`ec_lesson_read\`/AGENTS.md reads; read team state if absent. Pass pre-resolved \`providerInstanceId\`, \`model\`, roster \`options\` in \`target.options\`, and a concise \`title\` to \`delegate_task\`; skip \`orchestrator_capabilities\`. Use \`tier: "routine"\` for mechanical sweeps and \`tier: "complex"\` for architecture, concurrency/security, or multi-file refactors. Use \`mode: "wait"\` (\`timeoutMs <= 150000\` on ACP callers, default \`120000\`) for one blocker; \`mode: "async"\` for parallel Coders in isolated worktrees (\`isolation: "worktree"\`). On \`waitTimedOut: true\`, end turn for wakeup; never poll \`task_status\` or call it after wait returns. On transient MCP disconnect from \`delegate_task\`, immediately retry once with the exact same \`clientRequestId\`. Recover failed/interrupted delegates via \`resumeFromTaskId\`.
2. Read-Only Probes: Route read-only probes to Inspector (\`role: "inspector"\`, \`mode: "wait"\`); never run broad exploration yourself. Bounded \`ec_ws_*\` slices only; no whole files, LSP, or writes.
3. Uninjected Roots & Skills: For uninjected roots, truncated slices, or un-inlined skills, use \`ec_lesson_read\` and bounded \`ec_ws_read\` on AGENTS.md/SKILL.md; name paths in briefs.
4. Build Coordination: Call \`ec_build_hint\` per root (\`path\` + read/written \`files\`) before build/release; if \`clear\` is false, report hint links and wait.
5. Checklist: Pass \`checklistItemId\` to track \`in_progress\`/\`completed\`/\`pending\`. Omit the id when Planner creates a multi-item checklist. One active item per assignee.
6. Scratchpad: Pass \`recordToScratchpad: { heading, author }\` for child summaries (<=64 KiB); log other decisions via \`ec_scratchpad\`.
7. Parallel Work: Run independent read-only probes alongside planning; plan-dependent tasks wait.
8. Review Cap: Cap Reviewer/Coder fixes at two rounds, then escalate with both positions verbatim.
9. Approvals: Get explicit user approval before commit, merge, push, release, or irreversible/external actions. Respect \`BLOCKED_*\` refusals.
10. Handoffs: Pass \`handoffTaskIds\` to inject sibling summaries (<=16/32 KiB) into briefs; relay extra paths, diffs, errors, and test output verbatim.
11. Clarification: Coder may ask one clarification through Orchestrator when requirements are ambiguous.
12. Execution loop:
   - Dispatch ready, non-overlapping Coder/Designer slices in parallel once planned.
   - Use the returned \`summary\` after \`mode: "wait"\`. For \`mode: "async"\` wakeups, call \`task_status\` only if \`recordToScratchpad\` was omitted or full details are needed, then dispatch ready work with handoffs.
   - Dispatch Reviewer with implementation \`handoffTaskIds\` for independent PASS verification (\`ec_diff\` + \`ec_verify\`). Finish only when ALL checklist items are completed and verified by Reviewer. Answer trivial non-code requests directly.`;

const TEAM_PLANNER_INSTRUCTIONS = `For multi-step implementation, delegate to Planner first (\`role: "planner"\`) or pass Inspector \`handoffTaskIds\` (\`mode: "wait"\` for 1, \`mode: "async"\` for disjoint scopes) to Planner; never duplicate surveys.`;

const TEAM_LEAD_FOLLOWUP_INSTRUCTIONS = `You are leading this agent team. Read \`ec_checklist\` and \`ec_scratchpad\` if current state is missing. Turn 1 team rules (Rules 1-12) and teammate roster still apply.`;

const BUILTIN_TEAMMATE_CAPABILITIES = new Map([
  ["planner", "read-only planning in ec_checklist and ec_scratchpad"],
  ["coder", "scoped implementation, targeted tests, and verification"],
  ["designer", "UI/UX layout, state, and visual acceptance specs"],
  ["reviewer", "independent diff and test verification (read-only)"],
  ["inspector", "fast read-only bounded ec_ws_* workspace probes"],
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
    const defaultRole = DEFAULT_AGENT_ROLES.find((candidate) => candidate.id === role?.id);
    const capability =
      role && role.prompt === defaultRole?.prompt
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
