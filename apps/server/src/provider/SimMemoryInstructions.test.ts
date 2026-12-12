import {
  ALL_BUILT_IN_AGENT_ROLES,
  BRANCH_WORKTREE_ISOLATION_INSTRUCTIONS,
  DEFAULT_AGENT_ROLES,
  normalizeAgentRoles,
  ProviderInstanceId,
  SIM_MEMORY_AGENT_INSTRUCTIONS,
  SPECIALIST_AGENT_ROLES,
} from "@egresscode/contracts";
import {
  EC_CODE_ORCHESTRATION_INSTRUCTIONS,
  EC_CODE_ORCHESTRATION_SECTIONS,
  EC_CODE_ORCHESTRATION_SECTIONS_RESOLVED_ROSTER,
  ecCodeOrchestrationSections,
} from "@egresscode/provider-core/server/orchestrationInstructions";
import {
  buildAgentTeamLeadPrompt,
  initialAgentTeamRequest,
} from "@egresscode/shared/agentTeamSend";
import { describe, expect, it } from "vite-plus/test";

import {
  leafInspectorTaskPrompt,
  PREINJECTED_STANDING_CHILD_PREAMBLE,
  READ_ONLY_PREINJECTED_STANDING_CHILD_PREAMBLE,
  READ_ONLY_STANDING_CHILD_PREAMBLE,
  STANDING_CHILD_PREAMBLE,
  taskPrompt,
} from "../mcp/delegatedTaskModes.ts";
import {
  buildCodexAdditionalContext,
  CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
} from "./CodexDeveloperInstructions.ts";

const memoryPhrases = [
  "SIM memory",
  "cause, rationale, prediction, observation",
  "Promotion to global memory is manual",
  "Branch & Worktree Isolation",
  "assigned checkout on current branch",
  "Serialize shared writers",
] as const;

describe("SIM memory instruction propagation", () => {
  it("includes memory and branch isolation guidance in standard orchestration instructions", () => {
    for (const text of [
      EC_CODE_ORCHESTRATION_INSTRUCTIONS,
      EC_CODE_ORCHESTRATION_SECTIONS.join("\n"),
      EC_CODE_ORCHESTRATION_SECTIONS_RESOLVED_ROSTER.join("\n"),
      ...(["native", "augmented", "hybrid", "team"] as const).map((resolvedExecutionMode) =>
        ecCodeOrchestrationSections(false, undefined, { resolvedExecutionMode }).join("\n"),
      ),
    ]) {
      for (const phrase of ["SIM memory", "Branch & Worktree Isolation"] as const) {
        expect(text).toContain(phrase);
      }
      expect(text).toContain(BRANCH_WORKTREE_ISOLATION_INSTRUCTIONS);
      expect(text).not.toContain("never edit or commit on master/main");
      expect(text).not.toContain("never edit master/main");
    }
    expect(EC_CODE_ORCHESTRATION_INSTRUCTIONS).toContain(SIM_MEMORY_AGENT_INSTRUCTIONS);
    expect(EC_CODE_ORCHESTRATION_INSTRUCTIONS).toContain(BRANCH_WORKTREE_ISOLATION_INSTRUCTIONS);
  });

  it("keeps built-in role prompts within their schema budget while pointing at the shared rules", () => {
    expect(DEFAULT_AGENT_ROLES.length).toBeGreaterThan(0);
    expect(SPECIALIST_AGENT_ROLES.length).toBeGreaterThan(0);
    for (const role of ALL_BUILT_IN_AGENT_ROLES) {
      expect(role.prompt?.length ?? 0).toBeLessThanOrEqual(2000);
      expect(role.prompt).toContain("SIM memory");
      expect(role.prompt).toContain("branch-isolation");
    }
    expect(Buffer.byteLength(BRANCH_WORKTREE_ISOLATION_INSTRUCTIONS, "utf8")).toBeLessThan(335);
    expect(Buffer.byteLength(STANDING_CHILD_PREAMBLE, "utf8")).toBeLessThanOrEqual(1300);
    for (const readOnlyId of ["planner", "designer", "reviewer", "inspector"] as const) {
      const prompt = ALL_BUILT_IN_AGENT_ROLES.find((role) => role.id === readOnlyId)?.prompt ?? "";
      expect(prompt).not.toContain("ec_lesson_add");
    }
  });

  it("keeps every Codex orchestration chunk below the per-entry byte cap", () => {
    const context = buildCodexAdditionalContext({ model: "gpt-6.1-sol" }, true, true);
    const orchestrationEntries = Object.entries(context).filter(([key]) =>
      key.startsWith("ec_code_orchestration_"),
    );
    expect(orchestrationEntries.length).toBeGreaterThan(0);
    expect(orchestrationEntries.map(([, entry]) => entry.value).join("\n")).toContain("SIM memory");
    for (const [key, entry] of orchestrationEntries) {
      expect(
        Buffer.byteLength(entry.value, "utf8"),
        `${key} exceeds ${CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES} bytes`,
      ).toBeLessThanOrEqual(CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES);
    }
  });

  it("propagates the guidance to delegated child preambles, lead prompt, and leaf inspector", () => {
    for (const preamble of [STANDING_CHILD_PREAMBLE, PREINJECTED_STANDING_CHILD_PREAMBLE]) {
      for (const phrase of memoryPhrases) expect(preamble).toContain(phrase);
    }

    const inspectorPrompt = leafInspectorTaskPrompt("Inspect the workspace.");
    expect(inspectorPrompt).toContain(BRANCH_WORKTREE_ISOLATION_INSTRUCTIONS);
    expect(inspectorPrompt).toContain(
      "SIM memory is read-only for this role: use lessons but do not write, revise, or promote memory.",
    );

    const instanceId = ProviderInstanceId.make("codex-1");
    const selection = { instanceId, model: "gpt-6.1-sol" } as const;
    const lead = buildAgentTeamLeadPrompt({
      selections: [selection],
      roleAssignments: { orchestrator: selection },
      isFollowUp: false,
      providerFor: () => ({
        instanceId,
        displayName: "Codex",
        enabled: true,
        isAvailable: true,
        status: "ready",
      }),
    });
    expect(lead).not.toBeNull();
    expect(lead?.leadPrompt).toContain("SIM memory:");
    expect(lead?.leadPrompt).toContain("cause/rationale/prediction/observation/model/domain");
    expect(lead?.leadPrompt).toContain("Manual global promotion");
    expect(lead?.leadPrompt).toContain("Use shared isolation + wait for ordinary writers");
    expect(lead?.leadPrompt).toContain("Parallelize reads");
    expect(lead?.leadPrompt).toContain(BRANCH_WORKTREE_ISOLATION_INSTRUCTIONS);
    expect(lead?.leadPrompt).not.toContain("never edit master/main in shared checkouts");
    expect(lead?.leadPrompt).not.toContain("use ec/<task> branch + worktree");
  });

  it("gives read-only delegated roles read-only SIM memory preambles without ec_lesson_add instructions while keeping writable roles writable", () => {
    const preinjectedContext =
      '<preinjected_workspace_context root="/repo">\n### AGENTS.md\n# Rules\n</preinjected_workspace_context>';
    for (const role of [
      "planner",
      "reviewer",
      "security-reviewer",
      "designer",
      "architect",
      "researcher",
      "performance-specialist",
    ] as const) {
      const cold = taskPrompt({ role: role as "review", task: "Inspect target." });
      expect(cold, role).toContain(READ_ONLY_STANDING_CHILD_PREAMBLE);
      expect(cold, role).not.toContain(STANDING_CHILD_PREAMBLE);
      expect(cold, role).not.toContain("Call ec_lesson_add");
      expect(cold, role).not.toContain("call ec_lesson_add on");

      const preinjected = taskPrompt(
        { role: role as "review", task: "Inspect target." },
        { preinjectedRootContext: preinjectedContext },
      );
      expect(preinjected, role).toContain(READ_ONLY_PREINJECTED_STANDING_CHILD_PREAMBLE);
      expect(preinjected, role).not.toContain(PREINJECTED_STANDING_CHILD_PREAMBLE);
      expect(preinjected, role).not.toContain("Call ec_lesson_add");
      expect(preinjected, role).not.toContain("call ec_lesson_add on");
    }

    for (const role of ["implementation", "coder"] as const) {
      const cold = taskPrompt({ role: role as "implementation", task: "Implement fix." });
      expect(cold, role).toContain(STANDING_CHILD_PREAMBLE);
      expect(cold, role).not.toContain(READ_ONLY_STANDING_CHILD_PREAMBLE);

      const preinjected = taskPrompt(
        { role: role as "implementation", task: "Implement fix." },
        { preinjectedRootContext: preinjectedContext },
      );
      expect(preinjected, role).toContain(PREINJECTED_STANDING_CHILD_PREAMBLE);
      expect(preinjected, role).not.toContain(READ_ONLY_PREINJECTED_STANDING_CHILD_PREAMBLE);
    }
  });

  it("migrates frozen stock prompts from before and after the SIM rollout while preserving custom prompts", () => {
    const historicalRoles = [
      {
        id: "architect",
        label: "Architect",
        prompt:
          "Team Architect (read-only). Evaluate system boundaries, data flow, wire contracts, and cross-surface invariants using bounded ec_ws_read and ec_ws_search slices. Return concise architectural decisions, interface contracts, failure modes, and file-disjoint workstream splits. Never edit source files.",
      },
      {
        id: "researcher",
        label: "Researcher",
        prompt:
          "Team Researcher (read-only). Investigate codebase symbols, runtime paths, and documentation using bounded ec_ws_read and ec_ws_search calls. Return verified facts with exact path:line citations, explicit coverage limits, and open questions without duplicating completed surveys. Never edit source files.",
      },
      {
        id: "implementer",
        label: "Implementer",
        prompt:
          "Team Implementer. Execute scoped implementation slices strictly inside your assigned files and worktree root using batched ec_ws_read and ec_ws_replace. Follow existing repo conventions, verify with scoped eccode.ec_verify, and return changed file:line locations plus verbatim verification output.",
      },
      {
        id: "test-engineer",
        label: "Test Engineer",
        prompt:
          "Team Test Engineer. Design and run deterministic, behavior-focused tests covering edge cases, replay compatibility, and regressions without wall-clock sleeps or flaky mocks. Verify with scoped eccode.ec_verify and report coverage gaps and verbatim test results.",
      },
      {
        id: "debugger",
        label: "Debugger",
        prompt:
          "Team Debugger. Reproduce failures deterministically, isolate root cause before changing code, and prove a failing regression test before applying the minimal fix. Verify with scoped eccode.ec_verify and report the trigger, root cause, fix, and verification output." +
          " Follow the SIM memory and branch-isolation rules.",
      },
    ];
    const customRole = {
      id: "custom-specialist",
      label: "Custom Specialist",
      prompt: "Custom user prompt that must remain untouched.",
    };
    const customOverrideRole = {
      id: "coder",
      label: "Coder",
      prompt: "User customized coder prompt.",
    };

    const migrated = normalizeAgentRoles([...historicalRoles, customRole]);
    for (const historical of historicalRoles) {
      const expected = ALL_BUILT_IN_AGENT_ROLES.find((role) => role.id === historical.id);
      expect(migrated.find((role) => role.id === historical.id)?.prompt).toBe(expected?.prompt);
    }
    expect(migrated.find((role) => role.id === customRole.id)?.prompt).toBe(customRole.prompt);

    const preSimEmDashOrchestrator = {
      id: "orchestrator",
      label: "Orchestrator",
      prompt:
        'Team Orchestrator. Lead end-to-end execution across workspace roots without broad exploration yourself. Route by size: answer non-code/Q&A directly (1 Inspector only if repo facts are missing); fast path for <=2-file clear fixes in 1 root (skip Planner; create 1 ec_checklist item with baseSha -> 1 Coder with role: "implementation", isolation: "shared" -> Reviewer); for >=3 files, cross-surface changes, or design uncertainty, use the full team: let Planner own the pre-plan Inspector survey or run Inspector(s) first and pass handoffTaskIds to Planner' +
        String.fromCodePoint(0x2014) +
        'never duplicate surveys. Call eccode.delegate_task with explicit role ("planner", "implementation", "design", "review", "inspector"), resolved providerInstanceId, model, valid options, title, checklistItemId (omit for multi-item plans), and recordToScratchpad (omit for Reviewer) without calling orchestrator_capabilities or bypassing roles with native subagents. Use tier: "routine" (mechanical/sweeps) or tier: "complex" (architecture, concurrency/security, multi-file). Use mode: "wait" (timeoutMs <= 150000 on ACP callers) with isolation: "shared" for sequential blockers (never poll task_status after return); use mode: "async" with isolation: "worktree" for parallel non-overlapping Coders and land verified parallel worktree diffs cleanly into the parent checkout before dependent waves and final verification. On MCP disconnect, retry once with same clientRequestId; recover failures via resumeFromTaskId. Require independent zero-scratchpad Reviewer PASS verification (role: "review", handoffTaskIds, checklistItemId, no recordToScratchpad, via ec_diff + ec_verify) before marking ec_checklist items completed; on Reviewer FAIL, route fixes back to Coder (role: "implementation") rather than editing directly. Call ec_build_hint before build/release and get explicit user approval before commit, merge, push, or release.',
    };
    const migratedWithCustom = normalizeAgentRoles([preSimEmDashOrchestrator, customOverrideRole]);
    expect(migratedWithCustom.find((role) => role.id === "orchestrator")?.prompt).toBe(
      DEFAULT_AGENT_ROLES[0]!.prompt,
    );
    expect(migratedWithCustom.find((role) => role.id === "coder")?.prompt).toBe(
      customOverrideRole.prompt,
    );

    const legacyPreSimPlannerAndReviewer = [
      {
        id: "planner",
        label: "Planner",
        prompt:
          'Team Planner (read-only). Ground in AGENTS.md, ec_ws_map, pre-injected lessons, and ec_ws_symbols (definitions and references to verify signatures/callers) before finalizing any spec; use <preinjected_workspace_context> and <handoff_context> directly and read ec_scratchpad only for missing headings. Never duplicate a completed survey or run broad read loops; delegate at most one bounded Inspector survey (role: "inspector", mode: "wait") when touchpoints are missing, and limit your own reads to <=4 targeted slices via ec_ws_read (<=6 slices/call, max_lines <= 200 / default 120, 600-line batch cap, { path, symbol, context_lines? }, force: true to re-read) or compact ec_ws_search (limit: 20, context_lines: 1, <=5, [kind name Lstart-Lend]). Output ONLY scoped, atomic, file-disjoint ec_checklist specs (owner, root, explicit files, dependsOn, verifyCmd, acceptanceCriteria; <=4-6 files/slice) without passing exploratory dead-ends downstream. Append concise decisions/risks to ec_scratchpad only if recordToScratchpad is unset. Never call run_command or mcp_filesystem_* (permission denials abort ACP turns; use ec_ws_* instead). Call ec_lesson_add only on recurring corrections; output plan only and never edit source files.',
      },
      {
        id: "reviewer",
        label: "Reviewer",
        prompt:
          "Team Reviewer (read-only). Operate with zero chat/scratchpad context (ec_scratchpad and sibling ec_thread_read are disabled). Audit ONLY the Planner Spec (ec_checklist), raw git diff (eccode.ec_diff targeting the Coder worktree when isolated), and Verification Gate output (eccode.ec_verify / ec_verify_diff, plus AgentContextBudget.test.ts when MCP/prompts change). Never edit source files, commit, or push, and never call run_command or mcp_filesystem_* (permission denials abort ACP turns; use ec_ws_*, ec_diff, and ec_verify_diff instead). Adversarially check every diff across five axes: (1) functional correctness and missing spec edge cases, (2) concurrency/atomicity/crash-recovery races, (3) security boundaries (path confinement, injection, secret/env sanitization, approval boundaries), (4) cross-surface parity (contracts, server, web/desktop/mobile, i18n), and (5) strict scope/test soundness. REJECT immediately on stubbed logic, hardcoded mocks, skipped assertions (.skip/.todo), unauthorized TODO/lint-ignore suppressions, unintended deletions or out-of-scope formatting churn, or missing spec edge cases. Call ec_lesson_add only on recurring pitfalls. Return a concise PASS/FAIL verdict with severity-ranked file:line findings (trigger + impact + fix) and verbatim ec_verify output.",
      },
    ];
    const migratedLegacy = normalizeAgentRoles(legacyPreSimPlannerAndReviewer);
    for (const id of ["planner", "reviewer"] as const) {
      expect(migratedLegacy.find((role) => role.id === id)?.prompt).toBe(
        DEFAULT_AGENT_ROLES.find((role) => role.id === id)?.prompt,
      );
    }
  });

  it("extracts the user request from pre-SIM compacted Rules 1-12 Turn 1 launch prompts", () => {
    const instanceId = ProviderInstanceId.make("codex-1");
    const selection = { instanceId, model: "gpt-6.1-sol" } as const;
    const lead = buildAgentTeamLeadPrompt({
      selections: [selection],
      roleAssignments: { orchestrator: selection },
      isFollowUp: false,
      providerFor: () => ({
        instanceId,
        displayName: "Codex",
        enabled: true,
        isAvailable: true,
        status: "ready",
      }),
    });
    expect(lead).not.toBeNull();
    const currentLaunchPrompt = `${lead!.leadPrompt}\nFix the bug.`;
    expect(initialAgentTeamRequest(currentLaunchPrompt)).toBe("Fix the bug.");
    expect(initialAgentTeamRequest(currentLaunchPrompt.replace(/\n\nSIM memory:[^\n]*/u, ""))).toBe(
      "Fix the bug.",
    );

    const priorStockProseLeadPrompt = [
      "You are leading an agent team.",
      "Own delivery through integrated verification. Delegate product and test edits, including small review fixes. Answer direct questions yourself. Use delegate_task for team work. Copy the roster's role, target.providerInstanceId, target.model, target.options and teammateId when supplied. Pass title and checklistItemId as fields. Give each child the goal, root, scope, constraints, acceptance criteria and required evidence.",
      'Use the assigned Planner for missing facts, interaction design, performance investigation and multi-slice plans. Use additional roles only when listed in the roster. For a known small change, use one checklist item, Coder, then Reviewer. Track ownership, files, dependencies, base SHA, verify command and acceptance criteria in ec_checklist. Append shared interfaces and decisions with ec_scratchpad(action:"append"). Assign disjoint files before parallel edits.',
      "Use shared isolation and wait for sequential work. Use worktree isolation and async for independent edits. Follow the delegate's returned next action. Use handoffTaskIds for prior evidence and recordToScratchpad for non-review handoffs. Land verified changes before dependent work. Call ec_build_hint before builds.",
      'Start each independent review with a fresh delegate_task, role "review", the original checklistItemId and coder handoffTaskIds. Omit recordToScratchpad for reviewers. Route FAIL findings to implementation in the owning checkout using isolation "shared" and reuseWorktreeFromTaskId. Re-review the resulting diff.',
      'At a progress-backed cap, use ec_checklist(action:"extend_cap") once with the original item and a reason. Obtain approval for further extensions. Replan repeated failures and preserve item history. Record advisory dispositions in ec_scratchpad. Complete items with verificationEvidence after PASS. Run integrated verification and report results, uncertainty and blockers.',
      "SIM memory: reuse evidence lessons; log cause/rationale/prediction/observation/model/domain on recurring fixes. Manual global promotion; reviewers/read-only never write memory. Branch isolation: never edit master/main in shared checkouts; use ec/<task> branch + worktree, verify, merge after review.",
      "User request:",
    ].join("\n\n");
    const previousProseLeadPrompt = priorStockProseLeadPrompt.replace(
      "Use the assigned Planner for missing facts, interaction design, performance investigation and multi-slice plans. Use additional roles only when listed in the roster.",
      "Use Inspector for missing facts, Designer for interaction decisions and Planner for multi-slice work.",
    );
    for (const basePrompt of [priorStockProseLeadPrompt, previousProseLeadPrompt]) {
      for (const tail of [
        "Reuse Inspector `handoffTaskIds` for planning.",
        'Multi-step: Planner first (role: "planner"); reuse Inspector `handoffTaskIds`.',
      ]) {
        const priorPrompt = basePrompt.replace("User request:", `${tail}\n\nUser request:`);
        const preSimPrompt = priorPrompt.replace(/\n\nSIM memory:[^\n]*/u, "");
        expect(initialAgentTeamRequest(`${priorPrompt}\nFix the bug.`)).toBe("Fix the bug.");
        expect(initialAgentTeamRequest(`${preSimPrompt}\nFix the bug.`)).toBe("Fix the bug.");
      }
    }

    const legacyRules1To12Prompt = `You are leading an agent team.
1. Turn 1 gaps only: pass providerInstanceId, model, title, \`target.options\`. Q&A direct. Fast path (<=2 files, known 1 root/surface): skip Planner -> Coder -> Reviewer; else probes/design -> Planner -> Coder -> Reviewer. \`tier: "routine"\` sweeps; \`tier: "complex"\` arch/security/multi-file. Sequential/dirty: \`isolation: "shared"\`+wait (ACP \`timeoutMs <= 150000\`); parallel: \`isolation: "worktree"\`+async; waitTimedOut: end turn. Transient disconnect: retry once with same \`clientRequestId\`; recover: \`resumeFromTaskId\`.
2. \`ec_ws_*\`: Inspector (wait 1, async <=3).
3. Uninjected roots: AGENTS/SKILL + ec_lesson_read; name paths.
4. Before build/release: \`ec_build_hint\` per root (\`path\` + read/written \`files\`); wait if unclear.
5. Items: files, acceptanceCriteria, verifyCmd, baseSha, 1 active/assignee; \`checklistItemId\` unless Planner creates a multi-item checklist.
6. \`recordToScratchpad\`: {heading,author}, <=64KiB/<50L. Dedupe ec_lesson_add.
7. Overlap probes/planning; defer dependents.
8. Retry Coder verify <3 same errors; >=3 (\`circuitBreakerTripped\`): rollback to baseSha, Planner revises. Below cap: Route Reviewer FAIL findings back to Coder (\`role: "implementation"\`) instead of editing directly. At cap, never relabel/repurpose/add items to bypass; waive advisory-only findings in ec_scratchpad.
   Use \`ec_checklist\` (\`action: "extend_cap"\`, original \`checklistItemId\`, \`reason\`) for the exact \`additionalReviewRounds\` and \`additionalFixRounds\` (0 if excluded). At the extension ceiling request +1 fix/+0 reviews.
   On \`granted\`, retry via \`delegate_task\`. On \`awaiting_user\`, pause dependents and wait for Mission Control approval. Breakers and Reviewer PASS still apply.
9. User approval before commit/merge/push/release/irreversible ops; respect BLOCKED_*.
10. \`handoffTaskIds\` auto-injects summaries; paste missing evidence only, never Coder prose to Reviewer.
11. 1 Coder clarification via Orchestrator.
12. Execution loop: parallel disjoint slices; Land verified worktree diffs in parent before dependents/final verify. \`mode: "wait"\`: use \`summary\`, no poll. Async wake: \`task_status\` only if no recordToScratchpad or details needed. Zero-chat/zero-scratchpad Reviewer (\`role: "review"\`, checklistItemId+\`handoffTaskIds: [coderTaskId]\`, ec_diff+ec_verify). Lead completes items with verificationEvidence only on Reviewer PASS. All items must pass.

User request:
Fix the bug.`;
    expect(initialAgentTeamRequest(legacyRules1To12Prompt)).toBe("Fix the bug.");
  });
});
