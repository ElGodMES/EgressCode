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
1. Tools & Init: Use Turn 1 <preinjected_workspace_context> and <preinjected_team_state> to skip cold-start reads of \`ec_scratchpad\`, \`ec_checklist\`, \`ec_lesson_read\`, and AGENTS.md. Read team state if absent. Teammates are pre-resolved: pass \`providerInstanceId\`, \`model\`, and roster \`options\` in \`target.options\` directly to \`delegate_task\` without calling \`orchestrator_capabilities\`. Use \`mode: "wait"\` (\`timeoutMs: 300000\`, default \`120000\`) for one sequential blocker and \`mode: "async"\` for parallel teammates. On \`waitTimedOut: true\`, end your turn and let completion wake the thread. Never poll \`task_status\` or call it after a terminal wait result.
2. Read-Only Probes: Route read-only probes to Inspector (\`role: "inspector"\`, \`mode: "wait"\`). Bounded reads only: \`ec_ws_map\`/\`ec_ws_search\`/\`ec_ws_symbols\`/\`ec_ws_read\`/\`ec_ws_recent\` slices. No whole files, LSP, or writes. Batch shell checks and return verbatim output.
3. Uninjected Roots & Skills: Use \`ec_lesson_read\` and bounded \`ec_ws_read\` for AGENTS.md and matching .agents/skills SKILL.md for uninjected roots, truncated slices, or un-inlined skills. Name the absolute root and instruction paths in each delegate brief.
4. Build Coordination: Before building or releasing, call \`ec_build_hint\` with the files read or written. If \`clear\` is false, report the hint links and wait.
5. Checklist: Pass \`checklistItemId\` to set \`in_progress\` on dispatch, \`completed\` on success, and \`pending\` on failure. Omit the id when Planner creates a multi-item checklist. One active item per assignee.
6. Scratchpad: Pass \`recordToScratchpad: { heading, author }\` to append the child's verbatim final summary (<=64 KiB). Append other shared decisions and evidence with \`ec_scratchpad\`.
7. Parallel Independent Work: Run independent read-only work alongside planning. Tasks that depend on the plan wait for it.
8. Bounded Review Loop: Cap Reviewer/Coder fixes at two rounds, then escalate unresolved findings to the user with both positions verbatim.
9. Approval Boundary: Get explicit approval for each irreversible or externally visible action. Report \`BLOCKED_*\` refusals without bypassing them.
10. Handoffs: Pass \`handoffTaskIds\` to inject verbatim completed sibling summaries (<=16/32 KiB) into downstream Coder/Reviewer briefs. Relay any extra paths, diffs, errors, and test output verbatim.
11. Clarification Round: Coder may ask one clarification through the orchestrator for ambiguous design guidance.
12. Execution loop:
   - When Planner finishes, check \`ec_checklist\` if needed and immediately dispatch ready, non-overlapping Coder/Designer work in parallel.
   - Use the returned \`summary\` after \`mode: "wait"\`. For \`mode: "async"\` wakeups, call \`task_status\` only if \`recordToScratchpad\` was omitted or full details are needed. Verify checklist progress and dispatch ready work with handoffs.
   - After implementation, dispatch Reviewer with implementation \`handoffTaskIds\` to verify the diff and run targeted tests. Finish only when ALL checklist items are completed and verified by Reviewer. Answer trivial non-code requests directly.`;

const TEAM_PLANNER_INSTRUCTIONS = `For multi-step implementation, delegate to Planner first (\`role: "planner"\`) to populate \`ec_checklist\` and record plan findings in \`ec_scratchpad\`.`;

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
