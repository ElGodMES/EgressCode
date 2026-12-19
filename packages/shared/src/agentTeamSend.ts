import {
  ALL_BUILT_IN_AGENT_ROLES,
  BRANCH_WORKTREE_ISOLATION_INSTRUCTIONS,
  DEFAULT_AGENT_ROLES,
  legacyTeam2Assignments,
  normalizeAgentRoles,
  PRE_250K_BUDGET_TEAM_ROLE_PROMPTS,
  PRE_BOUNDED_REVIEW_TEAM_ROLE_PROMPTS,
  PRE_CODER_100_CALL_TEAM_ROLE_PROMPTS,
  PRE_DIRECT_PLANNING_TEAM_ROLE_PROMPTS,
  PREVIOUS_TEAM_ROLE_PROMPTS,
  PRIOR_TEAM_ROLE_PROMPTS,
  type AgentRole,
  type AgentRoleAssignments,
  type AgentTeam,
  type AgentTeamSlot,
  type ModelSelection,
  type OrchestratorMcpTaskRole,
  type ProviderInstanceId,
} from "@egresscode/contracts";

const TEAM_LEAD_HEADER = "You are leading an agent team.";
const LEGACY_TEAM_LEAD_HEADER = `You are leading an agent team. Use \`eccode.delegate_task\`, never native subagents.
Rules:`;
const PRIOR_PROSE_TEAM_LEAD_INSTRUCTIONS = [
  TEAM_LEAD_HEADER,
  "Own delivery through integrated verification. Delegate product and test edits, including small review fixes. Answer direct questions yourself. Use delegate_task for team work. Copy the roster's role, target.providerInstanceId, target.model, target.options and teammateId when supplied. Pass title and checklistItemId as fields. Give each child the goal, root, scope, constraints, acceptance criteria and required evidence.",
  'Use the assigned Planner for missing facts, interaction design, performance investigation and multi-slice plans. Use additional roles only when listed in the roster. For a known small change, use one checklist item, Coder, then Reviewer. Track ownership, files, dependencies, base SHA, verify command and acceptance criteria in ec_checklist. Append shared interfaces and decisions with ec_scratchpad(action:"append"). Assign disjoint files before parallel edits.',
  "Use shared isolation and wait for sequential work. Use worktree isolation and async for independent edits. Follow the delegate's returned next action. Use handoffTaskIds for prior evidence and recordToScratchpad for non-review handoffs. Land verified changes before dependent work. Call ec_build_hint before builds.",
  'Start each independent review with a fresh delegate_task, role "review", the original checklistItemId and coder handoffTaskIds. Omit recordToScratchpad for reviewers. Route FAIL findings to implementation in the owning checkout using isolation "shared" and reuseWorktreeFromTaskId. Re-review the resulting diff.',
  'At a progress-backed cap, use ec_checklist(action:"extend_cap") once with the original item and a reason. Obtain approval for further extensions. Replan repeated failures and preserve item history. Record advisory dispositions in ec_scratchpad. Complete items with verificationEvidence after PASS. Run integrated verification and report results, uncertainty and blockers.',
].join("\n\n");
const PREVIOUS_PROSE_TEAM_LEAD_INSTRUCTIONS = [
  TEAM_LEAD_HEADER,
  "Own delivery through integrated verification. Delegate product and test edits, including small review fixes. Answer direct questions yourself. Use delegate_task for team work. Copy the roster's role, target.providerInstanceId, target.model, target.options and teammateId when supplied. Pass title and checklistItemId as fields. Give each child the goal, root, scope, constraints, acceptance criteria and required evidence.",
  'Use Inspector for missing facts, Designer for interaction decisions and Planner for multi-slice work. For a known small change, use one checklist item, Coder, then Reviewer. Track ownership, files, dependencies, base SHA, verify command and acceptance criteria in ec_checklist. Append shared interfaces and decisions with ec_scratchpad(action:"append"). Assign disjoint files before parallel edits.',
  "Use shared isolation and wait for sequential work. Use worktree isolation and async for independent edits. Follow the delegate's returned next action. Use handoffTaskIds for prior evidence and recordToScratchpad for non-review handoffs. Land verified changes before dependent work. Call ec_build_hint before builds.",
  'Start each independent review with a fresh delegate_task, role "review", the original checklistItemId and coder handoffTaskIds. Omit recordToScratchpad for reviewers. Route FAIL findings to implementation in the owning checkout using isolation "shared" and reuseWorktreeFromTaskId. Re-review the resulting diff.',
  'At a progress-backed cap, use ec_checklist(action:"extend_cap") once with the original item and a reason. Obtain approval for further extensions. Replan repeated failures and preserve item history. Record advisory dispositions in ec_scratchpad. Complete items with verificationEvidence after PASS. Run integrated verification and report results, uncertainty and blockers.',
].join("\n\n");

const PREVIOUS_TEAM_LEAD_SIM_INSTRUCTIONS = `SIM memory: reuse evidence lessons; log cause/rationale/prediction/observation/model/domain on recurring fixes. Manual global promotion; reviewers/read-only never write memory. Branch isolation: never edit master/main in shared checkouts; use ec/<task> branch + worktree, verify, merge after review.`;
const TEAM_LEAD_SIM_INSTRUCTIONS = `SIM memory: reuse evidence lessons; log cause/rationale/prediction/observation/model/domain on recurring fixes. Manual global promotion; reviewers/read-only never write memory. ${BRANCH_WORKTREE_ISOLATION_INSTRUCTIONS}`;
const PRIOR_SIM_PROSE_TEAM_LEAD_INSTRUCTIONS = `${PRIOR_PROSE_TEAM_LEAD_INSTRUCTIONS}\n\n${PREVIOUS_TEAM_LEAD_SIM_INSTRUCTIONS}`;
const PREVIOUS_SIM_PROSE_TEAM_LEAD_INSTRUCTIONS = `${PREVIOUS_PROSE_TEAM_LEAD_INSTRUCTIONS}\n\n${PREVIOUS_TEAM_LEAD_SIM_INSTRUCTIONS}`;

// Keep recognizing queued wrappers from prior numbered rule generations.
const TEAM_LEAD_CAP_RULE = `   Use \`ec_checklist\` (\`action: "extend_cap"\`, original \`checklistItemId\`, \`reason\`) for the exact \`additionalReviewRounds\` and \`additionalFixRounds\` (0 if excluded). At the extension ceiling request +1 fix/+0 reviews.
   On \`granted\`, retry via \`delegate_task\`. On \`awaiting_user\`, pause dependents and wait for Mission Control approval. Breakers and Reviewer PASS still apply.`;
const PREVIOUS_TEAM_LEAD_CAP_RULE = `   On first cap hit with concrete progress without repeating errors, self-extend once. For later extensions or stalled rounds, pause dependents and get explicit user approval (<=6 lines).
   Extend via \`ec_checklist\` (\`action: "extend_cap"\`, original \`checklistItemId\`, \`reason\`). Set needed or approved \`additionalReviewRounds\`/\`additionalFixRounds\` (0 if excluded). Breakers and Reviewer PASS still apply.`;
const PREVIOUS_NUMBERED_TEAM_LEAD_INSTRUCTIONS = `${LEGACY_TEAM_LEAD_HEADER}
1. Fill Turn 1 gaps only. Pass providerInstanceId, model, title, \`target.options\`; skip orchestrator_capabilities. Q&A direct (1 Inspector if needed). Fast path (<=2 files, known 1 root/surface): skip Planner; 1 item -> Coder wait -> Reviewer wait. Else probes/design -> Planner -> Coder -> Reviewer. \`tier: "routine"\` sweeps; \`tier: "complex"\` arch/security/multi-file. Sequential/dirty: \`isolation: "shared"\` + wait (ACP \`timeoutMs <= 150000\`, default 120000); parallel: \`isolation: "worktree"\` + async. waitTimedOut: end turn. Transient disconnect: retry once with same \`clientRequestId\`; recover via \`resumeFromTaskId\`.
2. Read-only \`ec_ws_*\`: Inspector; wait 1, async <=3 disjoint.
3. Uninjected roots: bounded AGENTS/SKILL + ec_lesson_read; name paths.
4. Before build/release: \`ec_build_hint\` per root (\`path\` + read/written \`files\`); wait if not clear.
5. Atomic items: files, acceptanceCriteria, verifyCmd; clean baseSha, 1 active/assignee. \`checklistItemId\` unless Planner creates a multi-item checklist.
6. \`recordToScratchpad\`: {heading,author}, <=64 KiB, <50 lines. Dedupe ec_lesson_add after >1 constraint retry.
7. Overlap probes/planning; defer dependents.
8. Retry Coder verify <3 same errors; >=3 (\`circuitBreakerTripped\`): rollback to baseSha -> Planner revises. Below cap: Route Reviewer FAIL findings back to Coder (\`role: "implementation"\`) instead of editing directly.
   At item cap, never relabel/repurpose/add items to bypass. For advisory-only findings on verified patches, record waivers + rationale in ec_scratchpad.
   Use \`ec_checklist\` (\`action: "extend_cap"\`, original \`checklistItemId\`, \`reason\`) for the exact \`additionalReviewRounds\` and \`additionalFixRounds\` (0 if excluded). At the extension ceiling request +1 fix/+0 reviews.
   On \`granted\`, retry via \`delegate_task\`. On \`awaiting_user\`, pause dependents and wait for Mission Control approval. Breakers and Reviewer PASS still apply.
9. User approval before commit/merge/push/release/irreversible ops. Respect BLOCKED_*.
10. \`handoffTaskIds\` auto-injects summaries; paste missing evidence only, never Coder prose to Reviewer.
11. Coder gets 1 clarification via Orchestrator.
12. Execution loop:
    - Run disjoint slices in parallel. Land verified worktree diffs in parent before dependents/final verify.
    - \`mode: "wait"\`: use \`summary\`, no poll. Async wake: \`task_status\` only without recordToScratchpad or for missing details.
    - Zero-chat/zero-scratchpad Reviewer (\`role: "review"\`): omit recordToScratchpad, pass checklistItemId + \`handoffTaskIds: [coderTaskId]\`; verify via ec_diff + ec_verify. Lead completes items with verificationEvidence only on Reviewer PASS. All items must pass.`;
const PREVIOUS_CAP_RULE_TEAM_LEAD_INSTRUCTIONS = PREVIOUS_NUMBERED_TEAM_LEAD_INSTRUCTIONS.replace(
  TEAM_LEAD_CAP_RULE,
  PREVIOUS_TEAM_LEAD_CAP_RULE,
);
const LEGACY_COMPACT_TEAM_LEAD_INSTRUCTIONS = PREVIOUS_NUMBERED_TEAM_LEAD_INSTRUCTIONS.replace(
  LEGACY_TEAM_LEAD_HEADER,
  TEAM_LEAD_HEADER,
);
const PREVIOUS_LEGACY_COMPACT_TEAM_LEAD_INSTRUCTIONS =
  LEGACY_COMPACT_TEAM_LEAD_INSTRUCTIONS.replace(TEAM_LEAD_CAP_RULE, PREVIOUS_TEAM_LEAD_CAP_RULE);
const TEAM_LEAD_RULES_1_TO_12 = `${TEAM_LEAD_HEADER}
1. Turn 1 gaps only: pass providerInstanceId, model, title, \`target.options\`. Q&A direct. Fast path (<=2 files, known 1 root/surface): skip Planner -> Coder -> Reviewer; else probes/design -> Planner -> Coder -> Reviewer. \`tier: "routine"\` sweeps; \`tier: "complex"\` arch/security/multi-file. Sequential/dirty: \`isolation: "shared"\`+wait (ACP \`timeoutMs <= 150000\`); parallel: \`isolation: "worktree"\`+async; waitTimedOut: end turn. Transient disconnect: retry once with same \`clientRequestId\`; recover: \`resumeFromTaskId\`.
2. \`ec_ws_*\`: Inspector (wait 1, async <=3).
3. Uninjected roots: AGENTS/SKILL + ec_lesson_read; name paths.
4. Before build/release: \`ec_build_hint\` per root (\`path\` + read/written \`files\`); wait if unclear.
5. Items: files, acceptanceCriteria, verifyCmd, baseSha, 1 active/assignee; \`checklistItemId\` unless Planner creates a multi-item checklist.
6. \`recordToScratchpad\`: {heading,author}, <=64KiB/<50L. Dedupe ec_lesson_add.
7. Overlap probes/planning; defer dependents.
8. Retry Coder verify <3 same errors; >=3 (\`circuitBreakerTripped\`): rollback to baseSha, Planner revises. Below cap: Route Reviewer FAIL findings back to Coder (\`role: "implementation"\`) instead of editing directly. At cap, never relabel/repurpose/add items to bypass; waive advisory-only findings in ec_scratchpad.
${TEAM_LEAD_CAP_RULE}
9. User approval before commit/merge/push/release/irreversible ops; respect BLOCKED_*.
10. \`handoffTaskIds\` auto-injects summaries; paste missing evidence only, never Coder prose to Reviewer.
11. 1 Coder clarification via Orchestrator.
12. Execution loop: parallel disjoint slices; Land verified worktree diffs in parent before dependents/final verify. \`mode: "wait"\`: use \`summary\`, no poll. Async wake: \`task_status\` only if no recordToScratchpad or details needed. Zero-chat/zero-scratchpad Reviewer (\`role: "review"\`, checklistItemId+\`handoffTaskIds: [coderTaskId]\`, ec_diff+ec_verify). Lead completes items with verificationEvidence only on Reviewer PASS. All items must pass.`;
const SIM_NUMBERED_TEAM_LEAD_INSTRUCTIONS = `${TEAM_LEAD_RULES_1_TO_12}
13. SIM memory: reuse evidence lessons; log cause/rationale/prediction/observation/model/domain on recurring fixes. Manual global promotion; reviewers/read-only never write memory.
14. Branch isolation: never edit master/main in shared checkouts; use ec/<task> branch + worktree, verify, merge after review.`;
const PREVIOUS_SIM_NUMBERED_TEAM_LEAD_INSTRUCTIONS = SIM_NUMBERED_TEAM_LEAD_INSTRUCTIONS.replace(
  TEAM_LEAD_CAP_RULE,
  PREVIOUS_TEAM_LEAD_CAP_RULE,
);
const LEGACY_TEAM_LEAD_INSTRUCTIONS = `${LEGACY_TEAM_LEAD_HEADER}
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

const TEAM_LEAD_PROSE_INSTRUCTIONS = `${TEAM_LEAD_HEADER}\n\n${
  DEFAULT_AGENT_ROLES.find(({ id }) => id === "orchestrator")?.prompt?.replace(
    / Follow the SIM memory and branch-isolation rules\.$/u,
    "",
  ) ?? ""
}`;
const TEAM_LEAD_INSTRUCTIONS = `${TEAM_LEAD_PROSE_INSTRUCTIONS}\n\n${TEAM_LEAD_SIM_INSTRUCTIONS}`;

const PRE_CODER_100_CALL_TEAM_LEAD_PROSE = `${TEAM_LEAD_HEADER}\n\n${PRE_CODER_100_CALL_TEAM_ROLE_PROMPTS.orchestrator.replace(
  / Follow the SIM memory and branch-isolation rules\.$/u,
  "",
)}`;
const PRE_DIRECT_PLANNING_TEAM_LEAD_PROSE = `${TEAM_LEAD_HEADER}\n\n${PRE_DIRECT_PLANNING_TEAM_ROLE_PROMPTS.orchestrator.replace(
  / Follow the SIM memory and branch-isolation rules\.$/u,
  "",
)}`;
const PRE_250K_BUDGET_TEAM_LEAD_PROSE = `${TEAM_LEAD_HEADER}\n\n${PRE_250K_BUDGET_TEAM_ROLE_PROMPTS.orchestrator.replace(
  / Follow the SIM memory and branch-isolation rules\.$/u,
  "",
)}`;
const PRE_BOUNDED_REVIEW_TEAM_LEAD_PROSE = `${TEAM_LEAD_HEADER}\n\n${PRE_BOUNDED_REVIEW_TEAM_ROLE_PROMPTS.orchestrator.replace(
  / Follow the SIM memory and branch-isolation rules\.$/u,
  "",
)}`;
const PREVIOUS_TEAM_LEAD_PROSE = `${TEAM_LEAD_HEADER}\n\n${PREVIOUS_TEAM_ROLE_PROMPTS.orchestrator.replace(
  / Follow the SIM memory and branch-isolation rules\.$/u,
  "",
)}`;
const PRIOR_GENERATION_TEAM_LEAD_PROSE = `${TEAM_LEAD_HEADER}\n\n${PRIOR_TEAM_ROLE_PROMPTS.orchestrator.replace(
  / Follow the SIM memory and branch-isolation rules\.$/u,
  "",
)}`;
const RECOGNIZED_TEAM_LEAD_INSTRUCTIONS = [
  TEAM_LEAD_INSTRUCTIONS,
  TEAM_LEAD_PROSE_INSTRUCTIONS,
  `${PRE_CODER_100_CALL_TEAM_LEAD_PROSE}\n\n${TEAM_LEAD_SIM_INSTRUCTIONS}`,
  PRE_CODER_100_CALL_TEAM_LEAD_PROSE,
  `${PRE_DIRECT_PLANNING_TEAM_LEAD_PROSE}\n\n${TEAM_LEAD_SIM_INSTRUCTIONS}`,
  PRE_DIRECT_PLANNING_TEAM_LEAD_PROSE,
  `${PRE_250K_BUDGET_TEAM_LEAD_PROSE}\n\n${TEAM_LEAD_SIM_INSTRUCTIONS}`,
  PRE_250K_BUDGET_TEAM_LEAD_PROSE,
  `${PRE_BOUNDED_REVIEW_TEAM_LEAD_PROSE}\n\n${TEAM_LEAD_SIM_INSTRUCTIONS}`,
  PRE_BOUNDED_REVIEW_TEAM_LEAD_PROSE,
  `${PREVIOUS_TEAM_LEAD_PROSE}\n\n${TEAM_LEAD_SIM_INSTRUCTIONS}`,
  PREVIOUS_TEAM_LEAD_PROSE,
  `${PRIOR_GENERATION_TEAM_LEAD_PROSE}\n\n${TEAM_LEAD_SIM_INSTRUCTIONS}`,
  PRIOR_GENERATION_TEAM_LEAD_PROSE,
  PRIOR_SIM_PROSE_TEAM_LEAD_INSTRUCTIONS,
  PRIOR_PROSE_TEAM_LEAD_INSTRUCTIONS,
  PREVIOUS_SIM_PROSE_TEAM_LEAD_INSTRUCTIONS,
  PREVIOUS_PROSE_TEAM_LEAD_INSTRUCTIONS,
  SIM_NUMBERED_TEAM_LEAD_INSTRUCTIONS,
  PREVIOUS_SIM_NUMBERED_TEAM_LEAD_INSTRUCTIONS,
  TEAM_LEAD_RULES_1_TO_12,
  PREVIOUS_NUMBERED_TEAM_LEAD_INSTRUCTIONS,
  PREVIOUS_CAP_RULE_TEAM_LEAD_INSTRUCTIONS,
  LEGACY_COMPACT_TEAM_LEAD_INSTRUCTIONS,
  PREVIOUS_LEGACY_COMPACT_TEAM_LEAD_INSTRUCTIONS,
  LEGACY_TEAM_LEAD_INSTRUCTIONS,
  LEGACY_TEAM_LEAD_INSTRUCTIONS.replace(LEGACY_TEAM_LEAD_HEADER, TEAM_LEAD_HEADER),
] as const;

const TEAM_PLANNER_INSTRUCTIONS =
  'Delegate read-only surveys to the assigned Planner with role "planner".';
const PREVIOUS_TEAM_PLANNER_INSTRUCTIONS = `Reuse Inspector \`handoffTaskIds\` for planning.`;
const LEGACY_TEAM_PLANNER_INSTRUCTIONS = `Multi-step: Planner first (role: "planner"); reuse Inspector \`handoffTaskIds\`.`;

const TEAM_LEAD_FOLLOWUP_INSTRUCTIONS = `You are leading this agent team. Read \`ec_checklist\` and \`ec_scratchpad\` if current state is missing (filter by id and checklistItemId respectively). Turn 1 team instructions and teammate roster still apply. Route only proven blockers (unmet original criteria, even if pre-existing, or demonstrated patch regressions) to Coder; keep pre-existing defects outside the requested fix and suggestions ADVISORY (log dispositions; no new tasks or work unless the user opts in); re-review with prior blocker triggers and latest Coder \`handoffTaskIds\` for those blockers and repair regressions only, and request a fresh verdict for advisory-only FAIL.`;

const BUILTIN_TEAMMATE_CAPABILITIES = new Map<string, readonly [OrchestratorMcpTaskRole, string]>([
  ["planner", ["planner", "read-only inspection, interaction design, performance and planning"]],
  ["coder", ["implementation", "scoped edits, debugging, integration and targeted tests"]],
  ["designer", ["design", "UI/UX specs, visual checks"]],
  ["reviewer", ["review", "independent read-only verification and security review"]],
  ["inspector", ["inspector", "bounded read-only probes"]],
  ["architect", ["planner", "read-only system boundaries, contracts, and workstream splits"]],
  ["researcher", ["research", "read-only research"]],
  ["implementer", ["implementation", "scoped edits and targeted ec_verify"]],
  ["debugger", ["implementation", "deterministic reproduction, failing test first, minimal fix"]],
  ["security-reviewer", ["review", "independent zero-context security and boundary audit"]],
  ["test-engineer", ["test", "behavior tests"]],
  ["performance-specialist", ["inspector", "read-only bottleneck evidence"]],
  ["integration-specialist", ["implementation", "cross-surface wiring and parity verification"]],
]);

export function agentTeamTeammateLane(id: string): OrchestratorMcpTaskRole {
  return BUILTIN_TEAMMATE_CAPABILITIES.get(id)?.[0] ?? "general";
}

const IMPLICIT_TEAMMATE_IDS: Partial<Record<OrchestratorMcpTaskRole, string>> = {
  implementation: "coder",
  design: "designer",
  review: "reviewer",
  research: "researcher",
  test: "test-engineer",
};

export function implicitAgentTeamTeammateId(
  role: OrchestratorMcpTaskRole | undefined,
): string | undefined {
  return role === undefined ? undefined : IMPLICIT_TEAMMATE_IDS[role];
}

export type AgentTeamProviderSnapshot = {
  readonly instanceId: ProviderInstanceId;
  readonly displayName: string;
  readonly enabled: boolean;
  readonly isAvailable: boolean;
  readonly status: "ready" | "warning" | "error" | "disabled";
};

export function moveAgentTeam(
  teams: readonly AgentTeam[],
  fromIndex: number,
  toIndex: number,
): ReadonlyArray<AgentTeam> {
  if (
    fromIndex === toIndex ||
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= teams.length ||
    toIndex >= teams.length
  ) {
    return teams;
  }
  const next = teams.slice();
  const [moved] = next.splice(fromIndex, 1);
  if (moved === undefined) return teams;
  next.splice(toIndex, 0, moved);
  return next;
}

const RETIRED_TEAM_ROLE_ID = "planner";

export function isRetiredTeamRoleId(roleId: string): boolean {
  return roleId === RETIRED_TEAM_ROLE_ID;
}

function omitRetiredTeamRoleAssignments(
  assignments: AgentRoleAssignments | undefined,
): AgentRoleAssignments {
  if (!assignments) return {};
  if (!Object.hasOwn(assignments, RETIRED_TEAM_ROLE_ID)) return assignments;
  const resolved: Record<string, ModelSelection> = Object.create(null);
  for (const [roleId, selection] of Object.entries(assignments)) {
    if (isRetiredTeamRoleId(roleId)) continue;
    resolved[roleId] = selection;
  }
  return resolved;
}

export function resolveAgentTeamAssignments(
  slot: AgentTeamSlot,
  roles: readonly AgentRole[],
  assignments: AgentRoleAssignments | undefined,
  teams?: readonly AgentTeam[],
): AgentRoleAssignments {
  if (teams !== undefined) {
    return omitRetiredTeamRoleAssignments(teams.find((team) => team.id === slot)?.assignments);
  }
  if (slot === "team1") return omitRetiredTeamRoleAssignments(assignments);
  const resolved: Record<string, ModelSelection> = Object.create(null);
  for (const role of roles) {
    if (isRetiredTeamRoleId(role.id)) continue;
    if (role.fallbackModelSelection) resolved[role.id] = role.fallbackModelSelection;
  }
  return resolved;
}

/**
 * A thread override without a team list is a legacy two-slot override. The legacy
 * fields overrode Team 1 and Team 2 independently, so inherit the unaffected slot
 * and every named team from the fallback settings.
 */
export function effectiveAgentTeams(input: {
  readonly agentTeams: readonly AgentTeam[] | null | undefined;
  readonly agentRoles: readonly AgentRole[] | null | undefined;
  readonly agentRoleAssignments: AgentRoleAssignments | null | undefined;
  readonly fallbackTeams: readonly AgentTeam[];
  readonly fallbackRoles?: readonly AgentRole[] | undefined;
  readonly fallbackAssignments?: AgentRoleAssignments | undefined;
}): readonly AgentTeam[] {
  if (input.agentTeams != null) return input.agentTeams;
  // Older servers have only the two legacy fields. Seed empty default slots from
  // those fields here too; an intentional clear mirrors empty legacy fields and stays empty.
  const hasAnyFallbackTeamAssignments = input.fallbackTeams.some(
    (team) => Object.keys(team.assignments).length > 0,
  );
  const fallbackTeams = hasAnyFallbackTeamAssignments
    ? input.fallbackTeams
    : input.fallbackTeams.map((team) => {
        const primaryAssignments = input.fallbackAssignments;
        if (
          team.id === "team1" &&
          Object.keys(team.assignments).length === 0 &&
          primaryAssignments !== undefined &&
          Object.keys(primaryAssignments).length > 0
        ) {
          return { ...team, assignments: { ...primaryAssignments } };
        }
        if (team.id === "team2" && Object.keys(team.assignments).length === 0) {
          const secondary = legacyTeam2Assignments(input.fallbackRoles ?? []);
          if (Object.keys(secondary).length > 0) return { ...team, assignments: secondary };
        }
        return team;
      });
  if (input.agentRoles == null && input.agentRoleAssignments == null) return fallbackTeams;

  const fallbackTeam1 = fallbackTeams.find((team) => team.id === "team1");
  const fallbackTeam2 = fallbackTeams.find((team) => team.id === "team2");
  const team1Assignments = input.agentRoleAssignments ?? fallbackTeam1?.assignments ?? {};
  const team2Assignments =
    input.agentRoles != null
      ? legacyTeam2Assignments(input.agentRoles)
      : (fallbackTeam2?.assignments ?? {});
  const updatedFallbackTeams = fallbackTeams.map((team) => {
    if (team.id === "team1") {
      return { ...team, assignments: team1Assignments };
    }
    if (team.id === "team2") {
      return { ...team, assignments: team2Assignments };
    }
    return team;
  });
  const missingLegacySlots: AgentTeam[] = [
    ...(fallbackTeam1 === undefined
      ? [{ id: "team1", label: "Team 1", assignments: team1Assignments }]
      : []),
    ...(fallbackTeam2 === undefined
      ? [{ id: "team2", label: "Team 2", assignments: team2Assignments }]
      : []),
  ];
  return [...missingLegacySlots, ...updatedFallbackTeams];
}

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
  const rules = RECOGNIZED_TEAM_LEAD_INSTRUCTIONS.find((instructions) =>
    prompt.startsWith(instructions, offset),
  );
  if (rules === undefined) return undefined;
  const rulesEnd = offset + rules.length;

  const marker = "\n\nUser request:\n";
  const start = prompt.indexOf(marker, rulesEnd);
  if (start === -1) return undefined;
  let middle = prompt.slice(rulesEnd, start);
  for (const instructions of [
    TEAM_PLANNER_INSTRUCTIONS,
    PREVIOUS_TEAM_PLANNER_INSTRUCTIONS,
    LEGACY_TEAM_PLANNER_INSTRUCTIONS,
  ]) {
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
  const leadBase = orchestratorAssignment;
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
  const laneCounts = new Map<OrchestratorMcpTaskRole, number>();
  for (const [roleId, assigned] of input.roleAssignments) {
    if (roleId === "orchestrator" || isRetiredTeamRoleId(roleId) || !assigned) continue;
    const lane = agentTeamTeammateLane(roleId);
    laneCounts.set(lane, (laneCounts.get(lane) ?? 0) + 1);
  }
  const rosterLine = (assigned: ModelSelection, role?: AgentRole) => {
    const selection = input.sanitizeSelection?.(assigned) ?? assigned;
    const provider = input.providerFor(selection.instanceId);
    const label = (role?.label ?? "Teammate").replace(/\s+/gu, " ");
    const providerName = (provider?.displayName ?? selection.instanceId).replace(/\s+/gu, " ");
    const availability =
      provider?.enabled && provider.isAvailable && provider.status === "ready"
        ? ""
        : "\n  (provider unavailable, report it instead of delegating to it)";
    const id = role?.id ?? "";
    const lane = agentTeamTeammateLane(id);
    const summary = BUILTIN_TEAMMATE_CAPABILITIES.get(id)?.[1] ?? "general support";
    const teammateHint =
      role !== undefined &&
      (role.id !== IMPLICIT_TEAMMATE_IDS[lane] || (laneCounts.get(lane) ?? 0) > 1)
        ? ` teammateId ${JSON.stringify(role.id)}.`
        : "";
    const optionsHint =
      selection.options && selection.options.length > 0
        ? `, options ${JSON.stringify(selection.options)}`
        : "";
    return `- ${label} (${providerName}): providerInstanceId ${JSON.stringify(selection.instanceId)}, model ${JSON.stringify(selection.model)}${optionsHint}. role "${lane}". Use for: ${summary}.${teammateHint}${availability}`;
  };
  const coveredModels = new Set<string>();
  const rosterLines: string[] = [];
  const configuredIds = new Set(input.roles.map(({ id }) => id));
  const missingAssignedRoles = ALL_BUILT_IN_AGENT_ROLES.filter(
    ({ id }) => !configuredIds.has(id) && input.roleAssignments.has(id),
  );
  const roster = [...input.roles, ...missingAssignedRoles];
  for (const role of roster) {
    if (role.id === "orchestrator") continue;
    const assigned = input.roleAssignments.get(role.id);
    if (!assigned) continue;
    coveredModels.add(`${assigned.instanceId}\0${assigned.model}`);
    if (isRetiredTeamRoleId(role.id)) continue;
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
  return [
    orchestratorPrompt !== defaultPrompt ? orchestratorPrompt?.trim() : null,
    input.isFollowUp ? TEAM_LEAD_FOLLOWUP_INSTRUCTIONS : TEAM_LEAD_INSTRUCTIONS,
    rosterLines.length > 0 ? `Teammates:\n${rosterLines.join("\n")}` : null,
    input.isFollowUp ? "User follow-up request:" : "User request:",
  ]
    .filter(Boolean)
    .join("\n\n");
}
