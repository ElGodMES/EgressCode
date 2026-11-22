import {
  DEFAULT_AGENT_ROLES,
  normalizeAgentRoles,
  type AgentRoleAssignments,
  type ModelSelection,
  type ProviderInstanceId,
} from "@egresscode/contracts";

export const TEAM_LEAD_INSTRUCTIONS = `You are leading an agent team. Orchestrate end-to-end execution across your teammates until every part is implemented and verified.
Rules:
1. Tools & Init: Read \`ec_scratchpad\` and \`ec_checklist\` first. Teammates below are pre-resolved: pass their \`providerInstanceId\`, \`model\`, and roster \`options\` in \`target.options\` directly to \`delegate_task\` without calling \`orchestrator_capabilities\` (and do not call \`task_status\` after \`mode: "wait"\`). Prefer \`mode: "wait"\` (\`timeoutMs: 300000\`, default \`120000\`) when a single sequential teammate (Inspector, Planner, single Coder, Reviewer) blocks the next step so its result returns in the same turn without a wakeup reload; use \`mode: "async"\` when running multiple teammates in parallel (Inspector + Designer, parallel Coders) or continuing independent parent work, and if \`mode: "wait"\` returns \`waitTimedOut: true\` (\`status: "running"\`), end your turn and let completion wake the thread (never poll \`task_status\`).
2. Read-Only Probes: Route read-only probes and codebase exploration (surveys, symbol lookup, bounded file reads) to Inspector in a single \`delegate_task\` (\`mode: "wait"\`) instructing it to use \`ec_ws_map\`/\`ec_ws_search\`/\`ec_ws_symbols\`/\`ec_ws_read\`/\`ec_ws_recent\` for bounded reads. Never whole files, never LSP, never writes through those tools; batch any remaining shell checks into one command and return verbatim output directly (update \`ec_scratchpad\`/\`ec_checklist\` yourself from its returned \`summary\`).
3. Lesson & Skills: Before the first delegate for a root, call \`ec_lesson_read\` and \`ec_ws_read\` of that root's AGENTS.md, and find the matching skill under \`.agents/skills\`. The delegate task names the absolute root, the AGENTS.md path, and the skill path.
4. Build Coordination: Before any build or release of a folder, call \`ec_build_hint\` with the files the build reads or writes, and wait only when a hint reports a live thread on one of them.
5. Checklists: Track ordered tasks in \`ec_checklist\`; multiple items may be \`in_progress\` concurrently across parallel teammates or independent workstreams (at most one \`in_progress\` item per active assignee/workstream, aligned with Rule 7) so parallel teammates can mark their assigned item \`in_progress\` and \`completed\`.
6. Scratchpad: Append shared decisions, edits, test commands, and handoffs to \`ec_scratchpad\` (\`action: "append"\`).
7. Parallel Independent Work: Inspection-only tasks (Designer UI review, codebase surveys, read-only verification) may run parallel to the Planner. Only tasks that consume the plan's output wait for it. Sequential-by-default wastes wall-clock on every task.
8. Bounded Review Loop: Reviewer↔Coder fix cycles cap at 2 rounds. Anything unresolved after that escalates to the user with BOTH positions stated verbatim. No silent ping-ponging.
9. Approval Boundary: No teammate may take an irreversible or externally visible action (delete, deploy, send, ship, push to prod) without explicit user approval for that specific action. A prior approval never extends to a new action. When a tool refuses (BLOCKED_*), report the block. Never work around it.
10. Verbatim Relay: When handing artifacts between teammates, relay file paths, diffs, error text, and test output verbatim. Summaries are for the user, not for handoffs. A paraphrased error message is a corrupted error message.
11. Clarification Round: The Coder may request exactly one clarification round-trip through the orchestrator when design guidance is ambiguous, instead of guessing.
12. Execution loop:
   - When Planner returns the breakdown, inspect \`ec_checklist\` and immediately dispatch ready tasks to Coder/Designer (in parallel when file scopes do not overlap). Do NOT stop when planning ends.
   - When a teammate finishes, check \`task_status\`, append notes to \`ec_scratchpad\`, ensure its \`ec_checklist\` item is \`completed\` (teammates mark their own \`in_progress\`/\`completed\`), and dispatch ready non-overlapping tasks.
   - Once all implementation tasks are completed, dispatch a task to Reviewer to review the diff and run tests.
   - Do NOT declare the request completed after the first interaction, after planning, or after a single teammate finishes. Only declare the overall task finished when ALL checklist items are completed and verified by Reviewer.
   - For a truly trivial request (such as a simple greeting or general question requiring no code/repo changes), you may answer directly without delegating.`;

export const TEAM_PLANNER_INSTRUCTIONS = `Planning phase: For multi-step implementation, delegate to Planner first with \`role: "planner"\` to populate \`ec_checklist\` and append findings to \`ec_scratchpad\` (\`action: "append"\`), then immediately dispatch ready items to Coder/Designer (in parallel when file scopes do not overlap). For read-only probes and pre-plan codebase exploration, skip Planner and delegate to Inspector with the \`ec_ws_*\` bounded-read tools (map/search/symbols/read/recent).`;

export const TEAM_LEAD_FOLLOWUP_INSTRUCTIONS = `You are leading this agent team. Read \`ec_checklist\` and \`ec_scratchpad\` first; Turn 1 team rules (Rules 1–12) and teammate roster still apply. Do not stop until all checklist items are verified.`;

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
  const rosterLine = (label: string | undefined, selection: ModelSelection, prompt?: string) => {
    const provider = input.providerFor(selection.instanceId);
    const who = label
      ? `${label} (${provider?.displayName ?? selection.instanceId})`
      : (provider?.displayName ?? selection.instanceId);
    const availability =
      provider?.enabled && provider.isAvailable && provider.status === "ready"
        ? ""
        : " (provider unavailable, report it instead of delegating to it)";
    const brief = prompt ? ` Brief: ${prompt}` : "";
    const optionsHint =
      selection.options && selection.options.length > 0
        ? `, options ${JSON.stringify(selection.options)}`
        : "";
    return `- ${who}: providerInstanceId "${selection.instanceId}", model "${selection.model}"${optionsHint}.${brief}${availability}`;
  };
  const coveredModels = new Set<string>();
  const rosterLines: string[] = [];
  for (const role of normalizedRoles) {
    if (role.id === "orchestrator") continue;
    const assigned = effectiveRoleAssignments.get(role.id);
    if (!assigned) continue;
    coveredModels.add(`${assigned.instanceId}\0${assigned.model}`);
    rosterLines.push(rosterLine(role.label, assigned, role.prompt));
  }
  for (const selection of input.selections) {
    if (selection.instanceId === leadBase.instanceId && selection.model === leadBase.model) {
      continue;
    }
    if (coveredModels.has(`${selection.instanceId}\0${selection.model}`)) continue;
    rosterLines.push(rosterLine(undefined, selection));
  }
  const orchestratorRole = normalizedRoles.find((role) => role.id === "orchestrator");
  const hasPlannerTeammate = normalizedRoles.some(
    (role) =>
      role.id !== "orchestrator" &&
      (role.id === "planner" || role.label.toLowerCase().includes("planner")) &&
      effectiveRoleAssignments.has(role.id),
  );
  const leadPrompt = [
    orchestratorRole?.prompt,
    TEAM_LEAD_INSTRUCTIONS,
    hasPlannerTeammate ? TEAM_PLANNER_INSTRUCTIONS : null,
    rosterLines.length > 0 ? `Teammates:\n${rosterLines.join("\n")}` : null,
    "User request:",
  ]
    .filter((part) => part !== undefined && part !== null)
    .join("\n\n");
  return { orchestratorSelection: leadBase, leadPrompt };
}
