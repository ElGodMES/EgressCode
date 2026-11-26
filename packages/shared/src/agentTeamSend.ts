import {
  ALL_BUILT_IN_AGENT_ROLES,
  DEFAULT_AGENT_ROLES,
  normalizeAgentRoles,
  type AgentRole,
  type AgentRoleAssignments,
  type ModelSelection,
  type OrchestratorMcpTaskRole,
  type ProviderInstanceId,
} from "@egresscode/contracts";

const TEAM_LEAD_HEADER = `You are leading an agent team. Use \`eccode.delegate_task\`, never native subagents.
Rules:`;
const TEAM_LEAD_INSTRUCTIONS = `${TEAM_LEAD_HEADER}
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
    - Zero-chat/zero-scratchpad Reviewer (\`role: "review"\`): omit recordToScratchpad, pass checklistItemId + \`handoffTaskIds: [coderTaskId]\`; verify via ec_diff + ec_verify. Lead completes items with verificationEvidence only on Reviewer PASS. All items must pass.`;

// Keep recognizing queued wrappers from before the lead rules were compacted.
const LEGACY_TEAM_LEAD_INSTRUCTIONS = `${TEAM_LEAD_HEADER}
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

const TEAM_PLANNER_INSTRUCTIONS = `Reuse Inspector \`handoffTaskIds\` for planning.`;
const LEGACY_TEAM_PLANNER_INSTRUCTIONS = `Multi-step: Planner first (role: "planner"); reuse Inspector \`handoffTaskIds\`.`;

const TEAM_LEAD_FOLLOWUP_INSTRUCTIONS = `You are leading this agent team. Read \`ec_checklist\` and \`ec_scratchpad\` if current state is missing. Turn 1 team rules (Rules 1-12) and teammate roster still apply.`;

const BUILTIN_TEAMMATE_CAPABILITIES = new Map<string, readonly [OrchestratorMcpTaskRole, string]>([
  ["planner", ["planner", "read-only checklist planning"]],
  ["coder", ["implementation", "scoped edits and targeted tests"]],
  ["designer", ["design", "UI/UX specs and visual acceptance"]],
  ["reviewer", ["review", "independent read-only verification"]],
  ["inspector", ["inspector", "bounded read-only workspace probes"]],
  ["architect", ["planner", "read-only system boundaries, contracts, and workstream splits"]],
  ["researcher", ["research", "read-only codebase research"]],
  ["implementer", ["implementation", "scoped edits and targeted ec_verify"]],
  ["debugger", ["implementation", "deterministic reproduction, failing test first, minimal fix"]],
  ["security-reviewer", ["review", "independent zero-context security and boundary audit"]],
  ["test-engineer", ["test", "deterministic behavior tests"]],
  [
    "performance-specialist",
    ["inspector", "read-only hot-path, render, query, and bundle bottleneck evidence"],
  ],
  ["integration-specialist", ["implementation", "cross-surface wiring and parity verification"]],
]);

function summarizeTeammateBrief(prompt: string): string {
  const compact = prompt.trim().replace(/\s+/gu, " ");
  const limit = 140;
  const prefix = compact.slice(0, limit);
  const summary =
    compact.length > limit && compact[limit] !== " "
      ? prefix.replace(/ \S*$/u, "").replace(/[\uD800-\uDBFF]$/u, "")
      : prefix;
  return summary.trimEnd().replace(/[.!?]+$/u, "");
}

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
  if (customPrompt && prompt.startsWith(customPrompt)) {
    // Older wrappers kept the configured prompt's trailing whitespace.
    const separator = /^\s*\n\n/u.exec(prompt.slice(customPrompt.length))?.[0];
    if (separator) {
      const request = requestAfterTeamLeadRules(prompt, customPrompt.length + separator.length);
      if (request !== undefined) return request;
    }
  }

  const request = requestAfterTeamLeadRules(prompt, 0);
  if (request !== undefined || !hasLaunchAssignments) return request;

  const nestedHeader = `\n\n${TEAM_LEAD_HEADER}`;
  for (
    let nested = prompt.indexOf(nestedHeader);
    nested !== -1;
    nested = prompt.indexOf(nestedHeader, nested + nestedHeader.length)
  ) {
    const nestedRequest = requestAfterTeamLeadRules(prompt, nested + 2);
    if (nestedRequest !== undefined) return nestedRequest;
  }
  return undefined;
}

function requestAfterTeamLeadRules(prompt: string, offset: number): string | undefined {
  const rules = [TEAM_LEAD_INSTRUCTIONS, LEGACY_TEAM_LEAD_INSTRUCTIONS].find((instructions) =>
    prompt.startsWith(instructions, offset),
  );
  if (rules === undefined) return undefined;
  const rulesEnd = offset + rules.length;

  const marker = "\n\nUser request:\n";
  const start = prompt.indexOf(marker, rulesEnd);
  if (start === -1) return undefined;
  let middle = prompt.slice(rulesEnd, start);
  for (const instructions of [TEAM_PLANNER_INSTRUCTIONS, LEGACY_TEAM_PLANNER_INSTRUCTIONS]) {
    if (middle.startsWith(`\n\n${instructions}`)) {
      middle = middle.slice(2 + instructions.length);
      break;
    }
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
    const label = (role?.label ?? "Teammate").replace(/\s+/gu, " ");
    const providerName = (provider?.displayName ?? selection.instanceId).replace(/\s+/gu, " ");
    const availability =
      provider?.enabled && provider.isAvailable && provider.status === "ready"
        ? ""
        : "\n  (provider unavailable, report it instead of delegating to it)";
    const builtInRole = ALL_BUILT_IN_AGENT_ROLES.find((candidate) => candidate.id === role?.id);
    const [lane, presetSummary] = BUILTIN_TEAMMATE_CAPABILITIES.get(role?.id ?? "") ?? [
      "general",
      "general support",
    ];
    const summary =
      role?.prompt !== undefined && role.prompt !== builtInRole?.prompt
        ? summarizeTeammateBrief(role.prompt) || presetSummary
        : presetSummary;
    const optionsHint =
      selection.options && selection.options.length > 0
        ? `, options ${JSON.stringify(selection.options)}`
        : "";
    return `- ${label} (${providerName}): providerInstanceId ${JSON.stringify(selection.instanceId)}, model ${JSON.stringify(selection.model)}${optionsHint}. role "${lane}". Use for: ${summary}.${availability}`;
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
    orchestratorPrompt !== defaultPrompt ? orchestratorPrompt?.trim() : null,
    input.isFollowUp ? TEAM_LEAD_FOLLOWUP_INSTRUCTIONS : TEAM_LEAD_INSTRUCTIONS,
    !input.isFollowUp && hasPlannerTeammate ? TEAM_PLANNER_INSTRUCTIONS : null,
    rosterLines.length > 0 ? `Teammates:\n${rosterLines.join("\n")}` : null,
    input.isFollowUp ? "User follow-up request:" : "User request:",
  ]
    .filter(Boolean)
    .join("\n\n");
}
