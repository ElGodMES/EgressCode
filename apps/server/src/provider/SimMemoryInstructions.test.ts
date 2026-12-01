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
  "master/main",
  "isolated git worktree",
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
      const prompt = DEFAULT_AGENT_ROLES.find((role) => role.id === readOnlyId)?.prompt ?? "";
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
    expect(lead?.leadPrompt).toContain("13. SIM memory:");
    expect(lead?.leadPrompt).toContain("14. Branch isolation:");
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

  it("migrates all 14 immediate pre-SIM built-in defaults and the pre-SIM em-dash orchestrator while preserving custom prompts", () => {
    const simSuffix = " Follow the SIM memory and branch-isolation rules.";
    const immediatePreSimRoles = ALL_BUILT_IN_AGENT_ROLES.map((role) => {
      const prompt = role.prompt;
      expect(prompt?.endsWith(simSuffix)).toBe(true);
      if (prompt === undefined) {
        throw new Error(`Expected built-in role ${role.id} to define prompt`);
      }
      return {
        ...role,
        prompt: prompt.slice(0, -simSuffix.length),
      };
    });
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

    const migrated = normalizeAgentRoles([...immediatePreSimRoles, customRole]);
    for (const expected of ALL_BUILT_IN_AGENT_ROLES) {
      expect(migrated.find((role) => role.id === expected.id)?.prompt).toBe(expected.prompt);
    }
    expect(migrated.find((role) => role.id === customRole.id)?.prompt).toBe(customRole.prompt);

    const preSimEmDashOrchestrator = {
      id: "orchestrator",
      label: "Orchestrator",
      prompt: immediatePreSimRoles[0]!.prompt!.replace(
        "pass handoffTaskIds to Planner; never duplicate surveys.",
        `pass handoffTaskIds to Planner${String.fromCodePoint(0x2014)}never duplicate surveys.`,
      ),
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

    const preSimLeadPrompt = lead!.leadPrompt.replace(
      /\n13\. SIM memory:[^\n]*\n14\. Branch isolation:[^\n]*/u,
      "",
    );
    expect(preSimLeadPrompt).not.toBe(lead!.leadPrompt);
    const preSimLaunchPrompt = `${preSimLeadPrompt}\nFix the bug.`;
    expect(initialAgentTeamRequest(preSimLaunchPrompt)).toBe("Fix the bug.");
  });
});
