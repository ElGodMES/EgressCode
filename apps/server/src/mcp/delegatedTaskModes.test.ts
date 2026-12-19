import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ALL_BUILT_IN_AGENT_ROLES,
  DEFAULT_AGENT_ROLES,
  PRE_BOUNDED_REVIEW_TEAM_ROLE_PROMPTS,
  PRE_CODER_100_CALL_TEAM_ROLE_PROMPTS,
  PREVIOUS_TEAM_ROLE_PROMPTS,
  PRIOR_TEAM_ROLE_PROMPTS,
  NodeId,
  ProviderInstanceId,
  SPECIALIST_AGENT_ROLE_IDS,
  ThreadId,
} from "@egresscode/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { describe, expect, it } from "@effect/vitest";

import * as ServerConfig from "../config.ts";
import { formatHostEnvironmentXml } from "../environment/HostEnvironmentProbe.ts";
import * as ExecutionTelemetryMonitor from "../orchestration-v2/ExecutionTelemetryMonitor.ts";
import { recoveryRole } from "../orchestration-v2/subagentUsageLimitFallback.ts";
import {
  mutateTeamChecklist,
  mutateTeamScratchpad,
  recordTeamCompletionReceipt,
  teamScratchpadScope,
} from "../teamScratchpadStore.ts";
import {
  createDelegatedRootContextLoader,
  loadPreinjectedRootContext,
} from "./delegatedRootContext.ts";
import {
  candidateReviewerVerdictGuidance,
  delegatedRoleFromPrompt,
  filterReadOnlyDelegatedReceiptFiles,
  findDelegatedRole,
  formatHandoffContext,
  HOST_ENVIRONMENT_GUIDANCE,
  isIndependentReviewerRole,
  isLeafInspectorPrompt,
  isPlannerPrompt,
  isReadOnlyDelegatedRole,
  isReadOnlySpecialistRole,
  isReviewRoundRole,
  isVerificationRole,
  leafInspectorDelegationModes,
  leafInspectorDelegationRefused,
  leafInspectorTaskPrompt,
  LEAF_INSPECTOR_PROMPT_MARKER,
  localTaskLaunch,
  PREINJECTED_ROOT_CONTEXT_GUIDANCE,
  PREINJECTED_STANDING_CHILD_PREAMBLE,
  PLANNER_PROMPT_MARKER,
  plannerDelegationModes,
  READ_ONLY_PREINJECTED_STANDING_CHILD_PREAMBLE,
  READ_ONLY_STANDING_CHILD_PREAMBLE,
  readOnlySpecialistDelegationModes,
  reconcilePreinjectedStandingPreamble,
  resolveInteractionMode,
  resolveRuntimeMode,
  resolveSpecialistRoleId,
  restrictedDelegateTaskDenial,
  REVIEWER_REPORT_OPENING,
  reviewerDelegationModes,
  STANDING_CHILD_PREAMBLE,
  stripLeadingHostEnvironment,
  taskPrompt,
} from "./delegatedTaskModes.ts";
import {
  DEFAULT_READ_LINES,
  MAX_BATCH_READ_LINES,
  MAX_BATCH_READ_SLICES,
  MAX_READ_LINES,
} from "./toolkits/workspace/limits.ts";
import {
  EC_AGENT_TOOL_CONTRACTS,
  ecAgentToolContractSection,
} from "@egresscode/provider-core/server/orchestrationInstructions";
import * as WorkspaceRunState from "./WorkspaceRunState.ts";

it("puts sibling handoffs between workspace context and the task for each role", () => {
  const workspace =
    '<preinjected_workspace_context root="/repo">rules</preinjected_workspace_context>';
  const handoff = "### Handoff (task-1)\nVerbatim **report**";
  const task = "Continue the work";
  for (const role of ["general", "implementation", "planner", "inspector"] as const) {
    const prompt = taskPrompt(
      { role, task },
      { preinjectedRootContext: workspace, handoffContext: handoff },
    );
    expect(prompt).toContain(
      `${workspace}\n\n<handoff_context chars="${handoff.length}">\n${handoff}\n</handoff_context>\n\n${task}`,
    );
  }
});

it.each(["general", "implementation", "planner", "inspector"] as const)(
  "adds the full configured brief after the standing preamble for %s",
  (role) => {
    const task = "Inspect the queue.";
    const brief = "Keep the investigation bounded.\n\nReport evidence separately from hypotheses.";
    const block = `<role_brief>\n${brief}\n</role_brief>`;
    const workspace =
      '<preinjected_workspace_context root="/repo">rules</preinjected_workspace_context>';

    for (const preinjectedRootContext of [undefined, workspace]) {
      const options = { preinjectedRootContext };
      const baseline = taskPrompt({ role, task }, options);
      const prompt = taskPrompt(
        { role, task },
        { ...options, configuredRoleBrief: `  ${brief}\n` },
      );
      expect(prompt).toContain(block);
      expect(prompt.replace(`\n\n${block}`, "")).toBe(baseline);
      const marker = role === "planner" ? PLANNER_PROMPT_MARKER : LEAF_INSPECTOR_PROMPT_MARKER;
      if (role === "planner" || role === "inspector") {
        expect(prompt.startsWith(marker)).toBe(true);
      }
      const preamble =
        role === "inspector"
          ? "Do not edit files or start builds."
          : role === "planner"
            ? preinjectedRootContext === undefined
              ? READ_ONLY_STANDING_CHILD_PREAMBLE
              : READ_ONLY_PREINJECTED_STANDING_CHILD_PREAMBLE
            : preinjectedRootContext === undefined
              ? STANDING_CHILD_PREAMBLE
              : PREINJECTED_STANDING_CHILD_PREAMBLE;
      expect(prompt).toContain(`${preamble}\n\n${block}`);
      const taskWithBrief = { role, task: `${task}\n\n${brief}` };
      expect(taskPrompt(taskWithBrief, { ...options, configuredRoleBrief: brief })).toBe(
        taskPrompt(taskWithBrief, options),
      );
    }
  },
);

it.each([
  ["planner", "planner", 50],
  ["implementation", "coder", 100],
  ["review", "reviewer", 50],
] as const)(
  "delivers the role-appropriate tool-call stop ceiling without 10/14 conflicts for %s",
  (role, roleId, toolCallLimit) => {
    const task = "Inspect and report.";
    const brief = DEFAULT_AGENT_ROLES.find((entry) => entry.id === roleId)?.prompt;
    expect(brief).toBeDefined();
    const workspace =
      '<preinjected_workspace_context root="/repo">rules</preinjected_workspace_context>';
    for (const preinjectedRootContext of [undefined, workspace]) {
      const prompt = taskPrompt(
        { role, task },
        { preinjectedRootContext, configuredRoleBrief: brief },
      );
      if (role === "implementation") {
        expect(prompt).toMatch(
          /80% budget, 100 tool calls for Coder \(implementation\/implementer\), or 50 for other roles, whichever comes first/,
        );
        expect(prompt).not.toMatch(/or 50 tool calls/);
      } else {
        expect(prompt).toMatch(/80% budget or 50 tool calls, whichever comes first/);
      }
      expect(prompt).toMatch(
        new RegExp(`80% of token budget .* or ${toolCallLimit} tool calls, whichever comes first`),
      );
      expect(prompt).not.toMatch(/\b(?:10|14) tool calls/);
    }
  },
);

it("directs child prompts to use ec_ws_read on given locations while preserving preinjected exceptions", () => {
  const workspace =
    '<preinjected_workspace_context root="/repo">rules</preinjected_workspace_context>';
  for (const role of ["planner", "implementation", "review"] as const) {
    for (const preinjectedRootContext of [undefined, workspace]) {
      const prompt = taskPrompt({ role, task: "Check target." }, { preinjectedRootContext });
      expect(prompt).toContain("ec_ws_read given locations");
      if (preinjectedRootContext !== undefined) {
        expect(prompt).toContain("truncated/SKILL.md/other root");
      }
    }
  }
});

it("upgrades resumed stock pre-100 Coder configuredRoleBrief while preserving custom and non-Coder briefs", () => {
  const task = "Resume the assigned fix.";
  const oldCoderBrief = PRE_CODER_100_CALL_TEAM_ROLE_PROMPTS.coder;
  const currentCoderBrief = DEFAULT_AGENT_ROLES.find((entry) => entry.id === "coder")!.prompt!;
  const customCoderBrief = `${oldCoderBrief} Preserve custom team policy.`;
  const workspace =
    '<preinjected_workspace_context root="/repo">rules</preinjected_workspace_context>';

  for (const preinjectedRootContext of [undefined, workspace]) {
    for (const input of [
      { role: "implementation" as const, task },
      { teammateId: "coder", task },
      { resolvedSpecialistRole: "implementer" as const, task },
    ]) {
      const prompt = taskPrompt(input, {
        preinjectedRootContext,
        configuredRoleBrief: `  ${oldCoderBrief}\n`,
      });
      expect(prompt).toContain(`<role_brief>\n${currentCoderBrief}\n</role_brief>`);
      expect(prompt).not.toContain(oldCoderBrief);
      expect(prompt).not.toMatch(/or 50 tool calls/);
    }

    const customPrompt = taskPrompt(
      { role: "implementation", task, configuredRoleBrief: customCoderBrief },
      { preinjectedRootContext },
    );
    expect(customPrompt).toContain(`<role_brief>\n${customCoderBrief}\n</role_brief>`);
    expect(customPrompt).not.toContain(currentCoderBrief);

    const reviewerPrompt = taskPrompt(
      { role: "review", task },
      { preinjectedRootContext, configuredRoleBrief: oldCoderBrief },
    );
    expect(reviewerPrompt).toContain(`<role_brief>\n${oldCoderBrief}\n</role_brief>`);
    expect(reviewerPrompt).not.toContain(currentCoderBrief);

    const plannerPrompt = taskPrompt(
      { role: "planner", task },
      { preinjectedRootContext, configuredRoleBrief: oldCoderBrief },
    );
    expect(plannerPrompt).toContain(`<role_brief>\n${oldCoderBrief}\n</role_brief>`);
    expect(plannerPrompt).not.toContain(currentCoderBrief);
  }
});

describe("candidate-only reviewer verdict guidance", () => {
  const target = "a".repeat(64);
  const workspace =
    '<preinjected_workspace_context root="/repo">rules</preinjected_workspace_context>';
  const guidance = candidateReviewerVerdictGuidance(target);
  const reviewerLaunches = [
    { label: "fallback", input: { role: "review" as const }, options: {} },
    {
      label: "configured roles",
      input: { role: "review" as const },
      options: { roles: DEFAULT_AGENT_ROLES },
    },
    {
      label: "configured brief",
      input: { role: "review" as const, configuredRoleBrief: "Configured reviewer brief." },
      options: {},
    },
  ];

  it.each(
    reviewerLaunches.flatMap((launch) =>
      [undefined, workspace].map((preinjectedRootContext) => ({
        ...launch,
        preinjectedRootContext,
        form: preinjectedRootContext === undefined ? "plain" : "preinjected",
      })),
    ),
  )(
    "names the exact selected receipt for $label reviewers in the $form launch form",
    ({ input, options, preinjectedRootContext }) => {
      const task = "Review the selected candidate.";
      const baseOptions = { ...options, preinjectedRootContext };
      const ordinary = taskPrompt({ ...input, task }, baseOptions);
      const prompt = taskPrompt(
        { ...input, task },
        { ...baseOptions, candidateTargetReceiptId: target },
      );
      expect(guidance).toContain(`PASS\nCandidate receipt: ${target}`);
      expect(guidance).toContain(`FAIL\nCandidate receipt: ${target}`);
      expect(guidance).toContain(`candidate: { "receiptId": "${target}" }`);
      expect(prompt).toContain(`${guidance}\n\n`);
      expect(prompt.split(guidance)).toHaveLength(2);
      expect(prompt.replace(`${guidance}\n\n`, "")).toBe(
        ordinary.replace(`${REVIEWER_REPORT_OPENING}\n\n`, ""),
      );
      expect(ordinary).not.toContain("Candidate receipt:");
      expect(prompt).not.toContain(REVIEWER_REPORT_OPENING);
    },
  );

  it("leaves non-reviewer and receipt-less launches unchanged", () => {
    const task = "Implement the change.";
    for (const preinjectedRootContext of [undefined, workspace]) {
      const options = { preinjectedRootContext };
      expect(
        taskPrompt(
          { role: "implementation", task },
          { ...options, candidateTargetReceiptId: target },
        ),
      ).toBe(taskPrompt({ role: "implementation", task }, options));
      expect(
        taskPrompt({ role: "review", task }, { ...options, candidateTargetReceiptId: "  " }),
      ).toBe(taskPrompt({ role: "review", task }, options));
    }
  });
});

describe("reviewer report opening", () => {
  const workspace =
    '<preinjected_workspace_context root="/repo">rules</preinjected_workspace_context>';
  const task = "Review the diff.";
  const launches = [
    { label: "fallback review", input: { role: "review" as const, task }, options: {} },
    {
      label: "default roster review",
      input: { role: "review" as const, task },
      options: { roles: DEFAULT_AGENT_ROLES },
    },
    {
      label: "production default roster teammate review",
      input: {
        role: "review" as const,
        teammateId: "reviewer",
        configuredRoleBrief: DEFAULT_AGENT_ROLES.find((r) => r.id === "reviewer")?.prompt,
        task,
      },
      options: { roles: DEFAULT_AGENT_ROLES },
    },
    {
      label: "custom brief review",
      input: { role: "review" as const, task, configuredRoleBrief: "Custom reviewer brief." },
      options: {},
    },
    {
      label: "security reviewer",
      input: { task, resolvedSpecialistRole: "security-reviewer" as const },
      options: {},
    },
    { label: "header reviewer", input: { task: `Reviewer: ${task}` }, options: {} },
  ];

  it.each(
    launches.flatMap((launch) =>
      [undefined, workspace].map((preinjectedRootContext) => ({
        ...launch,
        preinjectedRootContext,
        form: preinjectedRootContext === undefined ? "plain" : "preinjected",
      })),
    ),
  )(
    "front-loads verdict, blockers and verification for $label in the $form form",
    ({ input, options, preinjectedRootContext }) => {
      const prompt = taskPrompt(input, { ...options, preinjectedRootContext });
      expect(prompt.split(REVIEWER_REPORT_OPENING)).toHaveLength(2);
      expect(prompt.indexOf(REVIEWER_REPORT_OPENING)).toBeLessThan(prompt.indexOf(task));
      expect(prompt).not.toContain("Native -> eccode tools");
      for (const part of ["PASS or FAIL", "Blocker:", "file:line", "Verification:"]) {
        expect(REVIEWER_REPORT_OPENING).toContain(part);
      }
    },
  );

  it("is omitted for candidate-only reviews and non-review roles", () => {
    const receipt = "b".repeat(64);
    const candidate = candidateReviewerVerdictGuidance(receipt);
    expect(candidate).toContain("overrides every other report format");
    expect(
      taskPrompt({ role: "review", task }, { candidateTargetReceiptId: receipt }),
    ).not.toContain(REVIEWER_REPORT_OPENING);
    // Remote delegation prepends the guidance to the task instead of passing the receipt option.
    expect(taskPrompt({ role: "review", task: `${candidate}\n\n${task}` })).not.toContain(
      REVIEWER_REPORT_OPENING,
    );
    expect(
      taskPrompt({
        role: "review",
        task: `${candidate}\n\n${formatHandoffContext("diff")}\n\n${task}`,
      }),
    ).not.toContain(REVIEWER_REPORT_OPENING);
    expect(taskPrompt({ role: "review", task: candidate })).not.toContain(REVIEWER_REPORT_OPENING);
    for (const role of ["implementation", "planner", "inspector", "test"] as const) {
      expect(taskPrompt({ role, task })).not.toContain(REVIEWER_REPORT_OPENING);
    }
  });

  it("preserves opening guidance when ordinary local or remote reviews quote candidate guidance", () => {
    const receipt = "c".repeat(64);
    const candidate = candidateReviewerVerdictGuidance(receipt);
    const diffHandoff = formatHandoffContext(
      `diff --git a/delegatedTaskModes.ts b/delegatedTaskModes.ts\n+const CANDIDATE_REVIEW_LEAD = "Candidate-only review.";\n+${candidate}`,
    );
    const falsePositiveTasks = [
      `${diffHandoff}\n\n${task}`,
      `Review this PR. Keep "Candidate-only review." behavior working.\n\n${task}`,
      `Review how the prompt formats:\n\n${candidate}`,
      `Candidate-only review. Explain why non-generated candidate prose must not suppress opening guidance.`,
    ];
    for (const ordinaryTask of falsePositiveTasks) {
      expect(taskPrompt({ role: "review", task: ordinaryTask })).toContain(REVIEWER_REPORT_OPENING);
      expect(
        taskPrompt({ role: "review", task: ordinaryTask }, { preinjectedRootContext: workspace }),
      ).toContain(REVIEWER_REPORT_OPENING);
    }
  });

  it("enforces bounded blocker and re-review rules in ordinary review openings including custom briefs while leaving candidate reviews unchanged", () => {
    expect(REVIEWER_REPORT_OPENING).toMatch(
      /FAIL only for an unmet original criterion \(always blocks, even if pre-existing\) or a demonstrated patch regression/i,
    );
    expect(REVIEWER_REPORT_OPENING).toMatch(
      /on re-review, check only prior blockers and repair regressions/i,
    );
    expect(REVIEWER_REPORT_OPENING).toMatch(
      /label pre-existing defects outside the requested fix and suggestions ADVISORY \(never FAIL for them\)/i,
    );
    expect(REVIEWER_REPORT_OPENING).toMatch(/requirement\/patch evidence/i);

    const customBrief = "Custom team reviewer instructions: check database migrations carefully.";
    const customReviewPrompt = taskPrompt(
      { role: "review", task, configuredRoleBrief: customBrief },
      { preinjectedRootContext: workspace },
    );
    expect(customReviewPrompt).toContain(REVIEWER_REPORT_OPENING);
    expect(customReviewPrompt).toContain(`<role_brief>\n${customBrief}\n</role_brief>`);

    const outgoingReviewerBrief = PRE_BOUNDED_REVIEW_TEAM_ROLE_PROMPTS.reviewer;
    expect(resolveSpecialistRoleId(undefined, outgoingReviewerBrief)).toBe("reviewer");
    expect(isIndependentReviewerRole(undefined, outgoingReviewerBrief)).toBe(true);
    expect(isReadOnlyDelegatedRole(undefined, outgoingReviewerBrief)).toBe(true);
  });
});

it("infers a fallback role from the new task after skipping the sibling report", () => {
  const firstUserPrompt = taskPrompt(
    { task: "Team Coder: implement the route" },
    {
      handoffContext:
        "### Handoff (other-task)\nQuoted delimiter:\n</handoff_context>\nTeam Planner.",
    },
  );
  expect(
    recoveryRole(
      {
        firstUserPrompt,
        delegatedTaskId: NodeId.make("new-task"),
        title: "Implement the route",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      },
      DEFAULT_AGENT_ROLES,
      undefined,
    )?.id,
  ).toBe("coder");
});

describe("delegatedTaskModes leaf Inspector", () => {
  it("marks leaf Inspector prompts and permits only read-only ec_scratchpad and ec_checklist access", () => {
    const prompt = taskPrompt({ task: "Find MAX_WALK_ENTRIES", role: "inspector" });
    expect(prompt.startsWith(LEAF_INSPECTOR_PROMPT_MARKER)).toBe(true);
    expect(prompt).toBe(leafInspectorTaskPrompt("Find MAX_WALK_ENTRIES"));
    expect(prompt).toContain("path:line");
    expect(prompt).toContain("delegate_task");
    expect(prompt).toContain("Do not delegate further");
    expect(prompt).toContain('ec_scratchpad (action: "read" only)');
    expect(prompt).toContain('ec_checklist (action: "read" only)');
    expect(prompt).toContain('ec_scratchpad or ec_checklist with action: "read" only');
    expect(prompt).toContain("ec_scratchpad (append/write/clear)");
    expect(prompt).toContain(
      "ec_checklist (add_item/update_item/remove_item/set/add/update/clear)",
    );
    expect(prompt).toContain("ec_lesson_add");
    expect(prompt).toContain("Do not edit files or start builds.");
    expect(prompt).not.toContain(PREINJECTED_ROOT_CONTEXT_GUIDANCE);
    expect(isLeafInspectorPrompt(prompt)).toBe(true);
    expect(delegatedRoleFromPrompt(prompt)).toBe("inspector");
    expect(!isLeafInspectorPrompt("ordinary task")).toBe(true);
  });

  it("embeds preinjectedRootContext with cold-start skip guidance while preserving markers and 1-arg callers", () => {
    const sampleContext = [
      '<preinjected_workspace_context root="/repo">',
      "### AGENTS.md",
      "# Repo Rules",
      "</preinjected_workspace_context>",
    ].join("\n");

    const workerNoCtx = taskPrompt({ task: "Update service", role: "implementation" });
    expect(
      workerNoCtx.startsWith(
        `Act as the implementation sub-agent for this task.\n\n${STANDING_CHILD_PREAMBLE}\n\nDo not build.`,
      ),
    ).toBe(true);
    expect(workerNoCtx).not.toContain("Native -> eccode tools");
    expect(workerNoCtx.endsWith("\n\nUpdate service")).toBe(true);
    expect(
      taskPrompt(
        { task: "Update service", role: "implementation" },
        { preinjectedRootContext: "   " },
      ),
    ).toBe(workerNoCtx);

    const workerWithCtx = taskPrompt(
      { task: "Update service", role: "implementation" },
      { preinjectedRootContext: sampleContext },
    );
    expect(workerWithCtx.startsWith("Act as the implementation sub-agent for this task.")).toBe(
      true,
    );
    expect(workerWithCtx).not.toContain(STANDING_CHILD_PREAMBLE);
    expect(workerWithCtx).toContain(PREINJECTED_STANDING_CHILD_PREAMBLE);
    expect(workerWithCtx).toContain(PREINJECTED_ROOT_CONTEXT_GUIDANCE);
    expect(workerWithCtx).toContain("AGENTS.md");
    expect(workerWithCtx).toContain("ec_lesson_read");
    expect(workerWithCtx).toContain(sampleContext);
    expect(workerWithCtx).toContain("\n\nUpdate service\n\n");
    expect(workerWithCtx.endsWith(PREINJECTED_STANDING_CHILD_PREAMBLE)).toBe(true);
    expect(workerWithCtx.indexOf(sampleContext)).toBeLessThan(
      workerWithCtx.indexOf("Update service"),
    );
    expect(delegatedRoleFromPrompt(workerWithCtx)).toBe("implementation");
    expect(isLeafInspectorPrompt(workerWithCtx)).toBe(false);

    const generalWithCtx = taskPrompt(
      { task: "Survey workspace" },
      { preinjectedRootContext: sampleContext },
    );
    expect(generalWithCtx.startsWith(PREINJECTED_ROOT_CONTEXT_GUIDANCE)).toBe(true);
    expect(generalWithCtx).not.toContain(STANDING_CHILD_PREAMBLE);
    expect(generalWithCtx).toContain(PREINJECTED_STANDING_CHILD_PREAMBLE);
    expect(generalWithCtx).toContain(sampleContext);
    expect(generalWithCtx).toContain("\n\nSurvey workspace\n\n");
    expect(generalWithCtx.endsWith(PREINJECTED_STANDING_CHILD_PREAMBLE)).toBe(true);

    const inspectorWithCtx = taskPrompt(
      { task: "Locate symbol", role: "inspector" },
      { preinjectedRootContext: sampleContext },
    );
    expect(inspectorWithCtx).toBe(
      leafInspectorTaskPrompt("Locate symbol", { preinjectedRootContext: sampleContext }),
    );
    expect(inspectorWithCtx.startsWith(LEAF_INSPECTOR_PROMPT_MARKER)).toBe(true);
    expect(isLeafInspectorPrompt(inspectorWithCtx)).toBe(true);
    expect(delegatedRoleFromPrompt(inspectorWithCtx)).toBe("inspector");
    expect(inspectorWithCtx).not.toContain("Call ec_lesson_read");
    expect(leafInspectorTaskPrompt("Locate symbol")).toContain("Call ec_lesson_read");
    expect(inspectorWithCtx).toContain(PREINJECTED_ROOT_CONTEXT_GUIDANCE);
    expect(inspectorWithCtx).toContain(sampleContext);
    expect(inspectorWithCtx.endsWith("\n\nLocate symbol")).toBe(true);
  });

  it("uses the pre-injected preamble variant only when actual pre-injected workspace context is present", () => {
    const embedded = taskPrompt({
      task: 'Fix it.\n\n<preinjected_workspace_context root="/repo">\nctx\n</preinjected_workspace_context>',
    });
    expect(embedded).not.toContain(STANDING_CHILD_PREAMBLE);
    expect(embedded.endsWith(PREINJECTED_STANDING_CHILD_PREAMBLE)).toBe(true);

    // Worktree delegates dispatch before their checkout exists, so taskPrompt
    // must keep STANDING_CHILD_PREAMBLE / READ_ONLY_STANDING_CHILD_PREAMBLE until
    // ProviderTurnStartService injects actual <preinjected_workspace_context>.
    const worktreeImpl = taskPrompt({
      task: "Do the work",
      role: "implementation",
      isolation: "worktree",
    });
    expect(worktreeImpl).toContain(STANDING_CHILD_PREAMBLE);
    expect(worktreeImpl).not.toContain(PREINJECTED_STANDING_CHILD_PREAMBLE);
    expect(worktreeImpl).not.toContain(PREINJECTED_ROOT_CONTEXT_GUIDANCE);

    for (const role of ["review", "design", "planner"] as const) {
      const worktreePrompt = taskPrompt({ task: "Do the work", role, isolation: "worktree" });
      expect(worktreePrompt).toContain(READ_ONLY_STANDING_CHILD_PREAMBLE);
      expect(worktreePrompt).not.toContain(READ_ONLY_PREINJECTED_STANDING_CHILD_PREAMBLE);
      expect(worktreePrompt).not.toContain(STANDING_CHILD_PREAMBLE);
      expect(worktreePrompt).not.toContain(PREINJECTED_STANDING_CHILD_PREAMBLE);
      expect(worktreePrompt).not.toContain(PREINJECTED_ROOT_CONTEXT_GUIDANCE);
    }

    const worktreeGeneral = taskPrompt({ task: "Do the work", isolation: "worktree" });
    expect(worktreeGeneral).toContain(STANDING_CHILD_PREAMBLE);
    expect(worktreeGeneral).not.toContain(PREINJECTED_STANDING_CHILD_PREAMBLE);
    expect(worktreeGeneral).not.toContain(PREINJECTED_ROOT_CONTEXT_GUIDANCE);

    // Non-tag or whitespace-only preinjectedRootContext must not emit pre-injected claims.
    for (const badContext of ["", "   \n  ", "plain text without tag"]) {
      const prompt = taskPrompt(
        { task: "Do the work", role: "implementation", isolation: "worktree" },
        { preinjectedRootContext: badContext },
      );
      expect(prompt).toContain(STANDING_CHILD_PREAMBLE);
      expect(prompt).not.toContain(PREINJECTED_STANDING_CHILD_PREAMBLE);
      expect(prompt).not.toContain(PREINJECTED_ROOT_CONTEXT_GUIDANCE);
    }

    const plannerWithCtx = taskPrompt(
      { task: "Map the plan", role: "planner" },
      {
        preinjectedRootContext:
          '<preinjected_workspace_context root="/repo">\nctx\n</preinjected_workspace_context>',
      },
    );
    expect(plannerWithCtx.startsWith(PLANNER_PROMPT_MARKER)).toBe(true);
    expect(plannerWithCtx).not.toContain(STANDING_CHILD_PREAMBLE);
    expect(plannerWithCtx).not.toContain(PREINJECTED_STANDING_CHILD_PREAMBLE);
    expect(plannerWithCtx).not.toContain(READ_ONLY_STANDING_CHILD_PREAMBLE);
    expect(plannerWithCtx).toContain(PREINJECTED_ROOT_CONTEXT_GUIDANCE);
    expect(plannerWithCtx).toContain("<preinjected_workspace_context");
    expect(plannerWithCtx.endsWith(READ_ONLY_PREINJECTED_STANDING_CHILD_PREAMBLE)).toBe(true);
    expect(plannerWithCtx.indexOf("<preinjected_workspace_context")).toBeLessThan(
      plannerWithCtx.indexOf("Map the plan"),
    );
    expect(isPlannerPrompt(plannerWithCtx)).toBe(true);

    // Prose mentioning <preinjected_workspace_context> without an actual injected
    // root-attributed opening tag must not switch to the pre-injected preamble.
    const proseMention =
      "Team Coder. Trust <preinjected_workspace_context> and <handoff_context>; fix the parser.";
    const workerProse = taskPrompt({ task: proseMention, role: "implementation" });
    expect(workerProse).toContain(STANDING_CHILD_PREAMBLE);
    expect(workerProse).not.toContain(PREINJECTED_STANDING_CHILD_PREAMBLE);

    const inspectorProse = leafInspectorTaskPrompt(proseMention);
    expect(inspectorProse).toContain("Call ec_lesson_read");
  });

  it.effect("inherits so an unsupported parent mode can step down", () =>
    Effect.gen(function* () {
      expect(leafInspectorDelegationModes()).toEqual({
        runtimeMode: "inherit",
        interactionMode: "inherit",
      });
      const resolved = yield* resolveRuntimeMode(
        "auto",
        leafInspectorDelegationModes().runtimeMode,
        {
          modelSelection: { instanceId: ProviderInstanceId.make("pi"), model: "pi" },
          supportedRuntimeModes: ["approval-required", "full-access"],
        },
      );
      expect(resolved).toBe("approval-required");
    }),
  );

  it.effect(
    "defaults Reviewer to full-access/default with ceiling clamping and step-down while preserving explicit escalation checks",
    () =>
      Effect.gen(function* () {
        expect(reviewerDelegationModes({})).toEqual({
          runtimeMode: "full-access",
          interactionMode: "default",
          clampRuntimeMode: true,
          clampInteractionMode: true,
        });
        expect(
          reviewerDelegationModes({ runtimeMode: "inherit", interactionMode: "inherit" }),
        ).toEqual({
          runtimeMode: "full-access",
          interactionMode: "default",
          clampRuntimeMode: true,
          clampInteractionMode: true,
        });
        expect(
          reviewerDelegationModes({ runtimeMode: "full-access", interactionMode: "plan" }),
        ).toEqual({
          runtimeMode: "full-access",
          interactionMode: "plan",
          clampRuntimeMode: false,
          clampInteractionMode: false,
        });

        const fullTarget = {
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          supportedRuntimeModes: ["approval-required", "auto", "full-access"] as const,
        };
        const narrowTarget = {
          modelSelection: { instanceId: ProviderInstanceId.make("narrow"), model: "narrow" },
          supportedRuntimeModes: ["approval-required", "auto"] as const,
        };
        const piTarget = {
          modelSelection: { instanceId: ProviderInstanceId.make("pi"), model: "pi" },
          supportedRuntimeModes: ["approval-required", "full-access"] as const,
        };

        const defaults = reviewerDelegationModes({});
        expect(
          yield* resolveRuntimeMode("full-access", defaults.runtimeMode, fullTarget, {
            clampToCeiling: defaults.clampRuntimeMode,
          }),
        ).toBe("full-access");
        expect(
          yield* resolveRuntimeMode("auto", defaults.runtimeMode, fullTarget, {
            clampToCeiling: defaults.clampRuntimeMode,
          }),
        ).toBe("auto");
        expect(
          yield* resolveRuntimeMode("full-access", defaults.runtimeMode, narrowTarget, {
            clampToCeiling: defaults.clampRuntimeMode,
          }),
        ).toBe("auto");
        expect(
          yield* resolveRuntimeMode("auto", defaults.runtimeMode, piTarget, {
            clampToCeiling: defaults.clampRuntimeMode,
          }),
        ).toBe("approval-required");

        expect(
          yield* resolveInteractionMode("default", defaults.interactionMode, {
            clampToCeiling: defaults.clampInteractionMode,
          }),
        ).toBe("default");
        expect(
          yield* resolveInteractionMode("plan", defaults.interactionMode, {
            clampToCeiling: defaults.clampInteractionMode,
          }),
        ).toBe("plan");

        const explicit = reviewerDelegationModes({
          runtimeMode: "full-access",
          interactionMode: "default",
        });
        const escalation = yield* resolveRuntimeMode("auto", explicit.runtimeMode, fullTarget, {
          clampToCeiling: explicit.clampRuntimeMode,
        }).pipe(Effect.flip);
        expect(escalation.code).toBe("runtime_mode_escalation_denied");

        const unsupported = yield* resolveRuntimeMode(
          "full-access",
          explicit.runtimeMode,
          narrowTarget,
          { clampToCeiling: explicit.clampRuntimeMode },
        ).pipe(Effect.flip);
        expect(unsupported.code).toBe("invalid_request");

        const interactionEscalation = yield* resolveInteractionMode(
          "plan",
          explicit.interactionMode,
          { clampToCeiling: explicit.clampInteractionMode },
        ).pipe(Effect.flip);
        expect(interactionEscalation.code).toBe("interaction_mode_escalation_denied");
      }),
  );

  it("refuses nested Inspector delegation and concurrent leaf Inspectors", () => {
    expect(
      leafInspectorDelegationRefused(
        { role: "inspector", isolation: undefined },
        { callerIsLeafInspector: true, activeLeafInspectorChildCount: 0 },
      ),
    ).toBe("Leaf Inspector delegates cannot call delegate_task.");

    expect(
      leafInspectorDelegationRefused(
        { role: "inspector", isolation: "worktree" },
        { callerIsLeafInspector: false, activeLeafInspectorChildCount: 0 },
      ),
    ).toBe('Leaf Inspector delegation uses the parent checkout. Omit isolation or use "shared".');

    expect(
      leafInspectorDelegationRefused(
        { role: "inspector", isolation: undefined },
        { callerIsLeafInspector: false, activeLeafInspectorChildCount: 3 },
      ) ?? "",
    ).toMatch(/limit of 3 active leaf Inspector/);

    expect(
      leafInspectorDelegationRefused(
        { role: "inspector" },
        { callerIsLeafInspector: false, activeLeafInspectorChildCount: 1 },
      ),
    ).toBeUndefined();

    expect(
      leafInspectorDelegationRefused(
        { role: "implementation", isolation: undefined },
        { callerIsLeafInspector: false, activeLeafInspectorChildCount: 1 },
      ),
    ).toBeUndefined();
  });
});

it.each([
  { teammateId: "performance-inspector" },
  { teammateId: "performance-specialist" },
  { task: "Performance Inspector: Inspect the hot path." },
  { title: "Performance Inspector" },
])("denies Planner delegation to a Performance Inspector (%j)", (request) => {
  expect(restrictedDelegateTaskDenial("planner", { ...request, role: "inspector" })?.code).toBe(
    "capability_denied",
  );
});

it("allows Planner delegation to an explicitly selected leaf Inspector even with a Performance Inspector header", () => {
  expect(
    restrictedDelegateTaskDenial("planner", {
      role: "inspector",
      teammateId: "inspector",
      task: "Performance Inspector: Inspect the hot path.",
      title: "Performance Inspector",
    }),
  ).toBeUndefined();
});

it("marks Planner prompts and anchors both restricted role markers to the first line", () => {
  const planner = taskPrompt({ task: "Plan the work", role: "planner" });
  expect(isPlannerPrompt(planner)).toBe(true);
  expect(delegatedRoleFromPrompt(`Ultrathink:\r\n${planner}`)).toBe("planner");
  expect(planner).toContain("Inspect directly with ec_ws_search");
  expect(planner).not.toContain('role: "inspector"');
  expect(planner).toContain(
    "PR, issue, CI, preview, theme, and workbench tools are omitted up front",
  );
  expect(planner).toContain("tool_search");
  const inspector = taskPrompt({ task: "Find MAX_WALK_ENTRIES", role: "inspector" });
  expect(inspector).toContain("your MCP tool list is trimmed to your core read surface");
  expect(inspector).toContain(
    "PR, issue, CI, preview, theme, and workbench MCP tools are omitted.",
  );
  const worker = taskPrompt({
    task: `Discuss these markers:\n${PLANNER_PROMPT_MARKER}\n${LEAF_INSPECTOR_PROMPT_MARKER}`,
    role: "implementation",
  });
  expect(isPlannerPrompt(worker)).toBe(false);
  expect(isLeafInspectorPrompt(worker)).toBe(false);
  expect(delegatedRoleFromPrompt(worker)).toBe("implementation");
  expect(plannerDelegationModes({})).toEqual({ runtimeMode: "inherit", interactionMode: "plan" });
  expect(plannerDelegationModes({ runtimeMode: "auto" })).toEqual({
    runtimeMode: "auto",
    interactionMode: "plan",
  });
});

it("shares delegated role normalization and leading marker stripping without touching mid-prompt prose", async () => {
  const { normalizeDelegatedRole, promptStart, stripDelegatedPromptMarker } =
    await import("@egresscode/shared/delegatedPrompt");
  const inspector = taskPrompt({ task: "Find MAX_WALK_ENTRIES", role: "inspector" });
  const planner = taskPrompt({ task: "Plan the work", role: "planner" });
  expect(promptStart(`  Ultrathink:\r\n${planner}`)).toBe(planner);
  expect(stripDelegatedPromptMarker(inspector).startsWith("Act as the Inspector")).toBe(true);
  expect(
    stripDelegatedPromptMarker(`Ultrathink:\n${planner}`).startsWith("Act as the planner"),
  ).toBe(true);
  const proseWithMarker = `Discuss ${PLANNER_PROMPT_MARKER} in prose`;
  expect(stripDelegatedPromptMarker(proseWithMarker)).toBe(proseWithMarker);
  expect(normalizeDelegatedRole(delegatedRoleFromPrompt(inspector))).toBe("inspector");
  expect(normalizeDelegatedRole(delegatedRoleFromPrompt(planner))).toBe("planner");
  expect(normalizeDelegatedRole("implementation")).toBe("coder");
  expect(normalizeDelegatedRole("review")).toBe("reviewer");
  expect(normalizeDelegatedRole("design")).toBe("designer");
});

it("injects configured or default operational briefs for implementation, review, design, planner, and custom inspector roles", () => {
  for (const [role, roleId] of [
    ["implementation", "coder"],
    ["review", "reviewer"],
    ["design", "designer"],
    ["planner", "planner"],
  ] as const) {
    const expectedBrief = ALL_BUILT_IN_AGENT_ROLES.find(
      (candidate) => candidate.id === roleId,
    )!.prompt!;
    const prompt = taskPrompt(
      { role, task: "Verify target module." },
      { roles: ALL_BUILT_IN_AGENT_ROLES },
    );
    expect(prompt).toContain(expectedBrief);
    expect(delegatedRoleFromPrompt(prompt)).toBe(role);
  }

  const customRoles = ALL_BUILT_IN_AGENT_ROLES.map((role) =>
    role.id === "reviewer"
      ? { ...role, prompt: "Custom Reviewer Brief: audit SQL queries and migrations." }
      : role.id === "inspector"
        ? { ...role, prompt: "Custom Inspector Brief: prioritize schema files." }
        : role,
  );
  const customReview = taskPrompt(
    { role: "review", task: "Check PR diff." },
    { roles: customRoles },
  );
  expect(customReview).toContain("Custom Reviewer Brief: audit SQL queries and migrations.");

  const defaultInspector = taskPrompt(
    { role: "inspector", task: "Locate symbol." },
    { roles: DEFAULT_AGENT_ROLES, preinjectedRootContext: "<preinjected_workspace_context />" },
  );
  expect(defaultInspector).not.toContain("Call ec_lesson_read");

  const customInspector = taskPrompt(
    { role: "inspector", task: "Locate symbol." },
    { roles: customRoles },
  );
  expect(customInspector).toContain("Custom Inspector Brief: prioritize schema files.");
});

it("omits duplicate role tool maps from taskPrompt while keeping role guardrails and static contract coverage", () => {
  const sampleContext =
    '<preinjected_workspace_context root="/repo">\n### AGENTS.md\n# Rules\n</preinjected_workspace_context>';

  const staleWorkspaceReadLimits = [
    "<=6 slices/call",
    "max_lines<=200",
    "default 120",
    "120 def",
    "600-line batch",
    "600 batch",
  ];
  const expectNoStaleWorkspaceReadLimits = (prompt: string) => {
    for (const stale of staleWorkspaceReadLimits) {
      expect(prompt).not.toContain(stale);
    }
  };

  const inspector = taskPrompt(
    { role: "inspector", task: "Find callers." },
    { preinjectedRootContext: sampleContext },
  );
  expect(inspector.startsWith(LEAF_INSPECTOR_PROMPT_MARKER)).toBe(true);
  expect(inspector).not.toContain("Native -> eccode tools");
  for (const snippet of [
    "soft wrap-up warning at 18 calls / 2,000 lines; hard block past 25 calls / 3,000 lines",
    "ec_ws_map",
    "ec_ws_symbols",
    "ec_ws_recent",
    'ec_scratchpad (action: "read" only)',
  ]) {
    expect(inspector).toContain(snippet);
  }
  expectNoStaleWorkspaceReadLimits(inspector);
  expect(inspector).not.toContain("`ec_ws_replace`");
  expect(inspector).not.toContain("`eccode.ec_ws_replace`");

  const planner = taskPrompt(
    { role: "planner", task: "Plan rollout." },
    { preinjectedRootContext: sampleContext },
  );
  expect(planner.startsWith(PLANNER_PROMPT_MARKER)).toBe(true);
  expect(planner).not.toContain("Native -> eccode tools");
  for (const snippet of ["Inspect directly with ec_ws_search", "ec_checklist", "ec_scratchpad"]) {
    expect(planner).toContain(snippet);
  }
  expectNoStaleWorkspaceReadLimits(planner);
  expect(planner).toContain("ec_ws_symbols");
  expect(planner).not.toContain("Initial MCP tools:");
  expect(planner).toContain(
    "PR, issue, CI, preview, theme, and workbench tools are omitted up front; use tool_search when deferred.",
  );
  expect(planner).toContain("Never call run_command or mcp_filesystem_*");
  expect(planner).not.toContain("ec_ws_replace");
  expect(planner).not.toContain("ec_ws_recent");
  expect(planner).toContain("Stay read-only.");

  for (const role of ["implementation", "coder"] as const) {
    const prompt = taskPrompt(
      { role: role as "implementation", task: "Implement feature." },
      { preinjectedRootContext: sampleContext },
    );
    expect(prompt.startsWith(`Act as the ${role} sub-agent for this task.`)).toBe(true);
    expect(delegatedRoleFromPrompt(prompt)).toBe(role);
    expect(prompt).not.toContain("Native -> eccode tools");
    expectNoStaleWorkspaceReadLimits(prompt);
  }

  for (const role of ["review", "reviewer"] as const) {
    const prompt = taskPrompt(
      { role: role as "review", task: "Audit changes." },
      { preinjectedRootContext: sampleContext },
    );
    expect(prompt.startsWith(`Act as the ${role} sub-agent for this task.`)).toBe(true);
    expect(delegatedRoleFromPrompt(prompt)).toBe(role);
    expect(prompt).not.toContain("Native -> eccode tools");
    expect(prompt).toContain("zero chat/scratchpad context");
    expectNoStaleWorkspaceReadLimits(prompt);
    expect(prompt).not.toContain("ec_scratchpad");
    expect(prompt).not.toContain("`ec_ws_replace`");
    expect(prompt).not.toContain("`eccode.ec_ws_replace`");
  }

  for (const role of [undefined, "general", "design"] as const) {
    const prompt = taskPrompt(
      { ...(role === undefined ? {} : { role }), task: "Handle task." },
      { preinjectedRootContext: sampleContext },
    );
    expect(prompt).not.toContain("Native -> eccode tools");
    expect(prompt).not.toContain(STANDING_CHILD_PREAMBLE);
    expect(prompt).not.toContain(READ_ONLY_STANDING_CHILD_PREAMBLE);
    if (role === "design") {
      expect(prompt).toContain(READ_ONLY_PREINJECTED_STANDING_CHILD_PREAMBLE);
      expect(prompt).not.toContain(PREINJECTED_STANDING_CHILD_PREAMBLE);
    } else {
      expect(prompt).toContain(PREINJECTED_STANDING_CHILD_PREAMBLE);
      expect(prompt).not.toContain(READ_ONLY_PREINJECTED_STANDING_CHILD_PREAMBLE);
      expect(prompt.startsWith(PREINJECTED_ROOT_CONTEXT_GUIDANCE)).toBe(true);
    }
  }
});

it("adds concise checkpoint handoff guidance only to Planner and Coder/implementation prompts", () => {
  const sampleContext =
    '<preinjected_workspace_context root="/repo">\n### AGENTS.md\n# Rules\n</preinjected_workspace_context>';
  const expectedSnippets = [
    'ec_scratchpad(action: "append", kind: "checkpoint"',
    "root: <primary root>",
    "files: [<one canonical relative file>]",
    "verified: false",
    "Finding:",
    "Evidence:",
    "Next:",
    "Checkpoint: <entryId>",
    "Do not checkpoint routine reads, guesses, or repeated observations",
  ];

  const checkpointInputs: ReadonlyArray<Parameters<typeof taskPrompt>[0]> = [
    { role: "planner", task: "Plan the auth fix." },
    { role: "implementation", task: "Implement the auth fix." },
    { role: "coder" as Parameters<typeof taskPrompt>[0]["role"], task: "Implement the auth fix." },
    {
      role: "implementer" as Parameters<typeof taskPrompt>[0]["role"],
      task: "Implement the auth fix.",
    },
    { role: "implementation", teammateId: "coder", task: "Implement the auth fix." },
  ];

  for (const input of checkpointInputs) {
    for (const preinjectedRootContext of [undefined, sampleContext]) {
      const prompt = taskPrompt(input, { preinjectedRootContext });
      for (const snippet of expectedSnippets) {
        expect(
          prompt,
          `${JSON.stringify(input)} (${preinjectedRootContext ? "preinjected" : "plain"})`,
        ).toContain(snippet);
      }
    }
  }

  const excludedInputs: ReadonlyArray<Parameters<typeof taskPrompt>[0]> = [
    { role: "review", task: "Audit the change." },
    { role: "reviewer" as Parameters<typeof taskPrompt>[0]["role"], task: "Audit the change." },
    {
      role: "security-reviewer" as Parameters<typeof taskPrompt>[0]["role"],
      task: "Audit security.",
    },
    { role: "debugger" as Parameters<typeof taskPrompt>[0]["role"], task: "Debug the crash." },
    { role: "implementation", teammateId: "debugger", task: "Debug the crash." },
    { role: "implementation", task: "Debugger: debug the crash." },
    { role: "test", task: "Run behavior tests." },
    {
      role: "test-engineer" as Parameters<typeof taskPrompt>[0]["role"],
      task: "Run behavior tests.",
    },
    {
      role: "integration-specialist" as Parameters<typeof taskPrompt>[0]["role"],
      task: "Wire across surfaces.",
    },
    { role: "architect" as Parameters<typeof taskPrompt>[0]["role"], task: "Audit boundaries." },
    { role: "research", task: "Research options." },
    { role: "researcher" as Parameters<typeof taskPrompt>[0]["role"], task: "Research options." },
    { role: "design", task: "Review UI specs." },
    { role: "inspector", task: "Locate callers." },
    {
      role: "performance-specialist" as Parameters<typeof taskPrompt>[0]["role"],
      task: "Measure bottleneck.",
    },
    { role: "general", task: "Handle misc work." },
  ];

  for (const input of excludedInputs) {
    for (const preinjectedRootContext of [undefined, sampleContext]) {
      const prompt = taskPrompt(input, { preinjectedRootContext });
      expect(prompt, `${JSON.stringify(input)}`).not.toContain("Checkpoint: <entryId>");
      expect(prompt, `${JSON.stringify(input)}`).not.toContain('kind: "checkpoint"');
    }
  }
});

it("aligns built-in workspace read limits across all roles and preserves custom briefs verbatim", () => {
  const sampleContext =
    '<preinjected_workspace_context root="/repo">\n### AGENTS.md\n# Rules\n</preinjected_workspace_context>';
  const staleWorkspaceReadLimits = [
    "<=6 slices/call",
    "max_lines <= 200",
    "max_lines<=200",
    "default 120",
    "120 def",
    "600-line batch",
    "600 batch",
  ];
  const roleCases = [
    { role: "inspector", roleId: "inspector", hasToolMap: true },
    { role: "planner", roleId: "planner", hasToolMap: true },
    { role: "implementation", roleId: "coder", hasToolMap: true },
    { role: "coder", roleId: "coder", hasToolMap: true },
    { role: "design", roleId: "designer", hasToolMap: false },
    { role: "designer", roleId: "designer", hasToolMap: false },
    { role: "review", roleId: "reviewer", hasToolMap: true },
    { role: "reviewer", roleId: "reviewer", hasToolMap: true },
  ] as const;

  for (const preinjectedRootContext of [undefined, sampleContext]) {
    for (const { role, roleId, hasToolMap } of roleCases) {
      const expectedBrief = ALL_BUILT_IN_AGENT_ROLES.find((entry) => entry.id === roleId)!.prompt!;
      const prompt = taskPrompt(
        {
          role: role as NonNullable<Parameters<typeof taskPrompt>[0]["role"]>,
          task: `Execute ${role} check.`,
        },
        {
          roles: ALL_BUILT_IN_AGENT_ROLES,
          ...(preinjectedRootContext === undefined ? {} : { preinjectedRootContext }),
        },
      );
      for (const stale of staleWorkspaceReadLimits) {
        expect(prompt).not.toContain(stale);
      }
      expect(prompt).toContain(expectedBrief);
      if (hasToolMap) {
        const contract = ecAgentToolContractSection(role);
        expect(contract).toContain(`reads<=${MAX_BATCH_READ_SLICES}`);
        expect(contract).toContain(`max_lines<=${MAX_READ_LINES}`);
        expect(contract).toContain(String(DEFAULT_READ_LINES));
        expect(contract).toContain(String(MAX_BATCH_READ_LINES));
      }
      expect(prompt).not.toContain("Native -> eccode tools");
    }
  }

  const customRolesBrief =
    "Custom user brief: keep <=6 slices/call, max_lines <= 200 / default 120, 600-line batch cap unchanged.";
  const customRoles = ALL_BUILT_IN_AGENT_ROLES.map((entry) =>
    entry.id === "designer" || entry.id === "coder"
      ? { ...entry, prompt: `${entry.label}: ${customRolesBrief}` }
      : entry,
  );
  expect(taskPrompt({ role: "design", task: "Review layout." }, { roles: customRoles })).toContain(
    `Designer: ${customRolesBrief}`,
  );
  expect(
    taskPrompt(
      { role: "implementation", task: "Implement view." },
      { roles: customRoles, preinjectedRootContext: sampleContext },
    ),
  ).toContain(`Coder: ${customRolesBrief}`);

  const customConfiguredBrief =
    "Configured verbatim brief: <=6 slices/call, max_lines <= 200 / default 120, 600-line batch cap.";
  expect(
    taskPrompt(
      { role: "design", task: "Review layout." },
      { roles: DEFAULT_AGENT_ROLES, configuredRoleBrief: customConfiguredBrief },
    ),
  ).toContain(`<role_brief>\n${customConfiguredBrief}\n</role_brief>`);
  expect(
    taskPrompt(
      { role: "inspector", task: "Inspect callers.", configuredRoleBrief: customConfiguredBrief },
      { roles: DEFAULT_AGENT_ROLES, preinjectedRootContext: sampleContext },
    ),
  ).toContain(`<role_brief>\n${customConfiguredBrief}\n</role_brief>`);
});

it("preserves leading role-header inference safety across updated Planner, Coder, and Reviewer default briefs", () => {
  const plannerBrief = ALL_BUILT_IN_AGENT_ROLES.find((role) => role.id === "planner")!.prompt!;
  const coderBrief = ALL_BUILT_IN_AGENT_ROLES.find((role) => role.id === "coder")!.prompt!;
  const reviewerBrief = ALL_BUILT_IN_AGENT_ROLES.find((role) => role.id === "reviewer")!.prompt!;

  expect(resolveSpecialistRoleId(undefined, plannerBrief)).toBeUndefined();
  expect(isIndependentReviewerRole(undefined, plannerBrief)).toBe(false);
  expect(resolveSpecialistRoleId(undefined, coderBrief)).toBeUndefined();
  expect(isIndependentReviewerRole(undefined, coderBrief)).toBe(false);
  expect(isReadOnlyDelegatedRole(undefined, coderBrief)).toBe(false);

  expect(resolveSpecialistRoleId(undefined, reviewerBrief)).toBe("reviewer");
  expect(isIndependentReviewerRole(undefined, reviewerBrief)).toBe(true);
  expect(isIndependentReviewerRole(undefined, PREVIOUS_TEAM_ROLE_PROMPTS.reviewer)).toBe(true);
  expect(isIndependentReviewerRole(undefined, PRIOR_TEAM_ROLE_PROMPTS.reviewer)).toBe(true);
  expect(isReadOnlyDelegatedRole(undefined, reviewerBrief)).toBe(true);

  const fallbackPlanner = taskPrompt({ role: "planner", task: "Plan the change." });
  expect(fallbackPlanner).toContain("One upfront pass; stop on acceptance/blocker/budget.");
  expect(fallbackPlanner).toContain("<=3 disjoint ec_checklist specs");

  const fallbackReviewer = taskPrompt({ role: "review", task: "Review the diff." });
  expect(fallbackReviewer).toContain("One fresh adversarial read-only pass");
  expect(fallbackReviewer).toContain(
    "boundaries, timing/concurrency, failure/reset/retry, isolation",
  );
  expect(fallbackReviewer).not.toContain("ec_scratchpad");

  const plannerPrompt = taskPrompt(
    { role: "planner", task: "Spec the retry protocol." },
    { roles: DEFAULT_AGENT_ROLES },
  );
  expect(isPlannerPrompt(plannerPrompt)).toBe(true);
  expect(delegatedRoleFromPrompt(plannerPrompt)).toBe("planner");
  expect(plannerPrompt).toContain("ec_ws_symbols");
  expect(plannerPrompt).not.toContain("Initial MCP tools:");
  expect(plannerPrompt).toContain(
    "PR, issue, CI, preview, theme, and workbench tools are omitted up front; use tool_search when deferred.",
  );
  expect(plannerPrompt).toContain("Never call run_command or mcp_filesystem_*");
  expect(plannerPrompt).toContain("Remain read-only on source and test files.");

  const reviewerPrompt = taskPrompt(
    { role: "review", task: "Audit the diff." },
    { roles: DEFAULT_AGENT_ROLES },
  );
  expect(delegatedRoleFromPrompt(reviewerPrompt)).toBe("review");
  expect(reviewerPrompt).toContain("Return PASS or FAIL first.");
  expect(reviewerPrompt).toContain("Remain read-only and independent of implementer conclusions.");
  expect(reviewerPrompt).not.toContain("ec_scratchpad");
  expect(reviewerPrompt).not.toContain("ec_lesson_add");
  expect(EC_AGENT_TOOL_CONTRACTS.reviewer).toContain("`ec_diff`");
  expect(EC_AGENT_TOOL_CONTRACTS.reviewer).toContain("`ec_verify`");
  expect(EC_AGENT_TOOL_CONTRACTS.reviewer).toContain("`ec_verify_diff`");
  expect(EC_AGENT_TOOL_CONTRACTS.reviewer).toContain("`ec_checklist` (`read`)");
  expect(reviewerPrompt).not.toContain('`ec_scratchpad` ("read" only)');

  for (const role of ["inspector", "planner", "review"] as const) {
    const prompt = taskPrompt({ role, task: "Inspect target." });
    expect(prompt).toContain("run_command");
    expect(prompt).toContain("mcp_filesystem_*");
    expect(prompt).toContain("permission denials abort ACP turns");
    if (role === "review") {
      expect(prompt).toContain("use ec_ws_*, ec_diff, ec_verify_diff)");
    } else {
      expect(prompt).toContain("use ec_ws_*)");
      expect(prompt).not.toContain("ec_verify_diff");
      if (role === "inspector") {
        expect(prompt).not.toContain("ec_diff");
      }
    }
  }

  for (const header of ["Reviewer", "Architect", "Researcher", "Security Reviewer"] as const) {
    const prompt = taskPrompt({ task: `${header}: Inspect target.` });
    expect(prompt).toContain("run_command");
    expect(prompt).toContain("mcp_filesystem_*");
    expect(prompt).toContain("permission denials abort ACP turns");
    if (header === "Reviewer") {
      expect(prompt).toContain("use ec_ws_*, ec_diff, ec_verify_diff)");
    } else {
      expect(prompt).toContain("use ec_ws_*)");
      if (header !== "Security Reviewer") {
        expect(prompt).not.toContain("ec_verify_diff");
        expect(prompt).not.toContain("ec_diff");
      }
    }
  }
});

it("infers built-in headerless specialist briefs and legacy headered briefs without false positives", () => {
  const builtInRoles = ALL_BUILT_IN_AGENT_ROLES;
  const briefFor = (id: string) => builtInRoles.find((role) => role.id === id)!.prompt!;

  const specialistExpectations = [
    { id: "reviewer", readOnly: true, independentReviewer: true, reviewRound: true },
    { id: "security-reviewer", readOnly: true, independentReviewer: true, reviewRound: true },
    {
      id: "performance-specialist",
      readOnly: true,
      independentReviewer: false,
      reviewRound: false,
    },
    { id: "debugger", readOnly: false, independentReviewer: false, reviewRound: false },
    {
      id: "integration-specialist",
      readOnly: false,
      independentReviewer: false,
      reviewRound: false,
    },
    { id: "architect", readOnly: true, independentReviewer: false, reviewRound: false },
    { id: "researcher", readOnly: true, independentReviewer: false, reviewRound: false },
    { id: "implementer", readOnly: false, independentReviewer: false, reviewRound: false },
    { id: "test-engineer", readOnly: false, independentReviewer: true, reviewRound: false },
  ] as const;

  for (const expected of specialistExpectations) {
    const rawBrief = briefFor(expected.id);
    for (const variant of [
      rawBrief,
      `${rawBrief}\n\nCheck the target module.`,
      rawBrief.replaceAll("\n", "\r\n"),
    ]) {
      expect(resolveSpecialistRoleId(undefined, variant)).toBe(expected.id);
      expect(isReadOnlySpecialistRole(undefined, variant)).toBe(expected.readOnly);
      expect(isReadOnlyDelegatedRole(undefined, variant)).toBe(expected.readOnly);
      expect(isIndependentReviewerRole(undefined, variant)).toBe(expected.independentReviewer);
      expect(isReviewRoundRole(undefined, variant)).toBe(expected.reviewRound);
    }
  }

  for (const nonSpecialistId of [
    "orchestrator",
    "planner",
    "coder",
    "designer",
    "inspector",
  ] as const) {
    const rawBrief = briefFor(nonSpecialistId);
    expect(resolveSpecialistRoleId(undefined, rawBrief)).toBeUndefined();
    expect(isIndependentReviewerRole(undefined, rawBrief)).toBe(false);
    expect(isReadOnlySpecialistRole(undefined, rawBrief)).toBe(false);
  }

  // Legacy headered prompts remain recognized after built-in defaults dropped leading role headings.
  for (const [legacyPrompt, expectedId, readOnly] of [
    ["Team Reviewer (read-only). Independently review the diff.", "reviewer", true],
    ["Team Security Reviewer (read-only). Audit trust boundaries.", "security-reviewer", true],
    [
      "Team Performance Inspector (read-only). Profile allocations.",
      "performance-specialist",
      true,
    ],
    ["Team Performance Specialist (read-only). Profile latency.", "performance-specialist", true],
    ["Team Debugger. Reproduce the failure first.", "debugger", false],
    ["Team Integration Specialist. Verify cross-surface seams.", "integration-specialist", false],
  ] as const) {
    expect(resolveSpecialistRoleId(undefined, legacyPrompt)).toBe(expectedId);
    expect(isReadOnlyDelegatedRole(undefined, legacyPrompt)).toBe(readOnly);
  }

  // Loose custom prompts, mid-prompt quotes, and <role_brief> wrappers must not misclassify.
  const reviewerBrief = briefFor("reviewer");
  const performanceBrief = briefFor("performance-specialist");
  for (const nonMatching of [
    "Independently review this note for clarity.",
    "Work in the roster's read-only inspector role only if asked later.",
    `Update the reviewer prompt.\n\n${reviewerBrief}`,
    `<role_brief>\n${reviewerBrief}\n</role_brief>\n\nGeneral follow-up task.`,
  ]) {
    expect(resolveSpecialistRoleId(undefined, nonMatching)).toBeUndefined();
    expect(isIndependentReviewerRole(undefined, nonMatching)).toBe(false);
    expect(isReadOnlyDelegatedRole(undefined, nonMatching)).toBe(false);
  }

  // Planner delegation guard still rejects raw headerless Performance Inspector briefs.
  expect(
    restrictedDelegateTaskDenial("planner", {
      role: "inspector",
      task: `${performanceBrief}\n\nInspect allocations.`,
    })?.code,
  ).toBe("capability_denied");
});

describe("reconcilePreinjectedStandingPreamble", () => {
  it("upgrades worker and inspector standing preambles when context is injected and downgrades/strips when absent", () => {
    const workerWithout = taskPrompt({
      role: "implementation",
      isolation: "worktree",
      task: "Implement feature.",
    });
    expect(workerWithout).toContain(STANDING_CHILD_PREAMBLE);

    const workerUpgraded = reconcilePreinjectedStandingPreamble(workerWithout, {
      hasPreinjectedContext: true,
    });
    expect(workerUpgraded).toContain(PREINJECTED_STANDING_CHILD_PREAMBLE);
    expect(workerUpgraded).not.toContain(STANDING_CHILD_PREAMBLE);
    // Idempotent when called again.
    expect(
      reconcilePreinjectedStandingPreamble(workerUpgraded, { hasPreinjectedContext: true }),
    ).toBe(workerUpgraded);

    const legacyPromptWithOrphanGuidance = `${PREINJECTED_ROOT_CONTEXT_GUIDANCE}\n\n${workerUpgraded}`;
    const workerDowngraded = reconcilePreinjectedStandingPreamble(legacyPromptWithOrphanGuidance, {
      hasPreinjectedContext: false,
    });
    expect(workerDowngraded).toContain(STANDING_CHILD_PREAMBLE);
    expect(workerDowngraded).not.toContain(PREINJECTED_STANDING_CHILD_PREAMBLE);
    expect(workerDowngraded).not.toContain(PREINJECTED_ROOT_CONTEXT_GUIDANCE);

    const inspectorWithout = leafInspectorTaskPrompt("Locate callers.");
    expect(inspectorWithout).toContain("Call ec_lesson_read");
    const inspectorUpgraded = reconcilePreinjectedStandingPreamble(inspectorWithout, {
      hasPreinjectedContext: true,
    });
    expect(inspectorUpgraded).not.toContain("Call ec_lesson_read");
    expect(inspectorUpgraded).toContain(
      'You may call ec_scratchpad or ec_checklist with action: "read" only for shared context.',
    );

    const inspectorDowngraded = reconcilePreinjectedStandingPreamble(inspectorUpgraded, {
      hasPreinjectedContext: false,
    });
    expect(inspectorDowngraded).toBe(inspectorWithout);

    for (const role of ["planner", "review", "design", "architect"] as const) {
      const readOnlyWithout = taskPrompt({ role: role as "planner", task: "Inspect changes." });
      expect(readOnlyWithout).toContain(READ_ONLY_STANDING_CHILD_PREAMBLE);
      const readOnlyUpgraded = reconcilePreinjectedStandingPreamble(readOnlyWithout, {
        hasPreinjectedContext: true,
      });
      expect(readOnlyUpgraded).toContain(READ_ONLY_PREINJECTED_STANDING_CHILD_PREAMBLE);
      expect(readOnlyUpgraded).not.toContain(READ_ONLY_STANDING_CHILD_PREAMBLE);
      expect(
        reconcilePreinjectedStandingPreamble(readOnlyUpgraded, { hasPreinjectedContext: true }),
      ).toBe(readOnlyUpgraded);

      const readOnlyDowngraded = reconcilePreinjectedStandingPreamble(readOnlyUpgraded, {
        hasPreinjectedContext: false,
      });
      expect(readOnlyDowngraded).toContain(READ_ONLY_STANDING_CHILD_PREAMBLE);
      expect(readOnlyDowngraded).not.toContain(READ_ONLY_PREINJECTED_STANDING_CHILD_PREAMBLE);
    }
  });
});

it("gives read-only delegated roles the read-only SIM preamble while keeping writable roles on the writable preamble", () => {
  const workspace =
    '<preinjected_workspace_context root="/repo">\n### AGENTS.md\n# Rules\n</preinjected_workspace_context>';
  expect(Buffer.byteLength(READ_ONLY_STANDING_CHILD_PREAMBLE, "utf8")).toBeLessThan(
    Buffer.byteLength(STANDING_CHILD_PREAMBLE, "utf8"),
  );
  expect(Buffer.byteLength(READ_ONLY_PREINJECTED_STANDING_CHILD_PREAMBLE, "utf8")).toBeLessThan(
    Buffer.byteLength(PREINJECTED_STANDING_CHILD_PREAMBLE, "utf8"),
  );

  for (const role of [
    "planner",
    "review",
    "reviewer",
    "security-reviewer",
    "designer",
    "design",
    "architect",
    "researcher",
    "research",
    "performance-specialist",
  ] as const) {
    const cold = taskPrompt({ role: role as "review", task: "Evaluate target." });
    expect(cold, role).toContain(READ_ONLY_STANDING_CHILD_PREAMBLE);
    expect(cold, role).not.toContain(STANDING_CHILD_PREAMBLE);
    expect(cold, role).not.toContain(PREINJECTED_STANDING_CHILD_PREAMBLE);
    expect(cold, role).not.toContain("call ec_lesson_add on that root");
    expect(cold, role).toContain(
      "SIM memory is read-only for this role: use lessons when evidence supports them, but do not write, revise, or promote memory.",
    );
    expect(cold, role).not.toContain("ec_lesson_add");
    expect(cold, role).toContain("Do not edit files or start builds.");

    const preinjected = taskPrompt(
      { role: role as "review", task: "Evaluate target." },
      { preinjectedRootContext: workspace },
    );
    expect(preinjected, role).toContain(READ_ONLY_PREINJECTED_STANDING_CHILD_PREAMBLE);
    expect(preinjected, role).not.toContain(READ_ONLY_STANDING_CHILD_PREAMBLE);
    expect(preinjected, role).not.toContain(STANDING_CHILD_PREAMBLE);
    expect(preinjected, role).not.toContain(PREINJECTED_STANDING_CHILD_PREAMBLE);
    expect(preinjected, role).not.toContain("call ec_lesson_add on that root");
  }

  for (const role of [
    "implementation",
    "coder",
    "implementer",
    "debugger",
    "integration-specialist",
    "test-engineer",
    "general",
  ] as const) {
    const cold = taskPrompt({ role: role as "implementation", task: "Implement target." });
    expect(cold, role).toContain(STANDING_CHILD_PREAMBLE);
    expect(cold, role).not.toContain(READ_ONLY_STANDING_CHILD_PREAMBLE);

    const preinjected = taskPrompt(
      { role: role as "implementation", task: "Implement target." },
      { preinjectedRootContext: workspace },
    );
    expect(preinjected, role).toContain(PREINJECTED_STANDING_CHILD_PREAMBLE);
    expect(preinjected, role).not.toContain(READ_ONLY_PREINJECTED_STANDING_CHILD_PREAMBLE);
  }
});

describe("host environment pre-injection", () => {
  const hostXml = formatHostEnvironmentXml({
    os: "win32",
    arch: "x64",
    shell: "powershell 5.1 (no '&&')",
    runtimes: { node: "24.1.0", python: "3.12.4", git: "2.47.1", rustc: "absent", cargo: "absent" },
    cli: { vp: "0.1.0", pnpm: "10.0.0", npm: "10.9.0" },
    browsers: { chrome: "absent", msedge: "absent" },
  });
  const workspace =
    '<preinjected_workspace_context root="/repo">\n### AGENTS.md\n# Rules\n</preinjected_workspace_context>';
  const hostBlock = `${HOST_ENVIRONMENT_GUIDANCE}\n\n${hostXml}`;
  const occurrences = (text: string, needle: string) => text.split(needle).length - 1;

  it("exports a one-line guidance that trusts <host_environment> and skips discovery commands", () => {
    expect(HOST_ENVIRONMENT_GUIDANCE).not.toMatch(/[\r\n\u2014]/);
    for (const token of [
      "<host_environment>",
      "node -v",
      "python --version",
      "rustc -V",
      "Get-Command",
      "where",
      "which",
    ]) {
      expect(HOST_ENVIRONMENT_GUIDANCE).toContain(token);
    }
  });

  it("emits the guidance once ahead of a leading <host_environment> alongside workspace context", () => {
    for (const role of ["general", "implementation", "planner", "inspector", "review"] as const) {
      const prompt = taskPrompt(
        { role, task: "Fix the queue." },
        { preinjectedRootContext: `${hostXml}\n\n${workspace}` },
      );
      expect(occurrences(prompt, HOST_ENVIRONMENT_GUIDANCE), role).toBe(1);
      expect(occurrences(prompt, hostXml), role).toBe(1);
      expect(prompt, role).toContain(hostBlock);
      expect(prompt.indexOf(hostXml), role).toBeLessThan(
        prompt.indexOf("<preinjected_workspace_context"),
      );
      expect(prompt, role).toContain(`${PREINJECTED_ROOT_CONTEXT_GUIDANCE}\n\n${workspace}`);
      if (role === "planner" || role === "review") {
        expect(prompt, role).toContain(READ_ONLY_PREINJECTED_STANDING_CHILD_PREAMBLE);
        expect(prompt, role).not.toContain(READ_ONLY_STANDING_CHILD_PREAMBLE);
        expect(prompt, role).not.toContain(PREINJECTED_STANDING_CHILD_PREAMBLE);
        expect(prompt, role).not.toContain(STANDING_CHILD_PREAMBLE);
      } else if (role !== "inspector") {
        expect(prompt, role).toContain(PREINJECTED_STANDING_CHILD_PREAMBLE);
        expect(prompt, role).not.toContain(STANDING_CHILD_PREAMBLE);
      }
    }
  });

  it("keeps the standing preamble when only <host_environment> is pre-injected", () => {
    for (const role of ["general", "implementation", "planner"] as const) {
      const prompt = taskPrompt(
        { role, task: "Fix the queue." },
        { preinjectedRootContext: hostXml },
      );
      expect(occurrences(prompt, hostBlock), role).toBe(1);
      if (role === "planner") {
        expect(prompt, role).toContain(READ_ONLY_STANDING_CHILD_PREAMBLE);
        expect(prompt, role).not.toContain(READ_ONLY_PREINJECTED_STANDING_CHILD_PREAMBLE);
      } else {
        expect(prompt, role).toContain(STANDING_CHILD_PREAMBLE);
        expect(prompt, role).not.toContain(PREINJECTED_STANDING_CHILD_PREAMBLE);
      }
      expect(prompt, role).not.toContain(PREINJECTED_ROOT_CONTEXT_GUIDANCE);
    }
    const inspector = leafInspectorTaskPrompt("Locate callers.", {
      preinjectedRootContext: hostXml,
    });
    expect(inspector).toContain(hostBlock);
    expect(inspector).toContain("Call ec_lesson_read");
  });

  it("omits the guidance when no <host_environment> is pre-injected", () => {
    for (const role of ["general", "implementation", "planner", "inspector"] as const) {
      const withWorkspace = taskPrompt(
        { role, task: "Fix the queue." },
        { preinjectedRootContext: workspace },
      );
      expect(withWorkspace, role).not.toContain(HOST_ENVIRONMENT_GUIDANCE);
      expect(taskPrompt({ role, task: "Fix the queue." }), role).not.toContain(
        HOST_ENVIRONMENT_GUIDANCE,
      );
    }
  });

  it("strips orphaned guidance in reconcilePreinjectedStandingPreamble only when <host_environment> is absent", () => {
    const withHost = taskPrompt(
      { role: "implementation", task: "Fix the queue." },
      { preinjectedRootContext: hostXml },
    );
    for (const hasPreinjectedContext of [true, false]) {
      expect(reconcilePreinjectedStandingPreamble(withHost, { hasPreinjectedContext })).toContain(
        hostBlock,
      );
      const orphaned = withHost.replace(`\n\n${hostXml}`, "");
      expect(orphaned).toContain(HOST_ENVIRONMENT_GUIDANCE);
      const reconciled = reconcilePreinjectedStandingPreamble(orphaned, { hasPreinjectedContext });
      expect(reconciled).not.toContain(HOST_ENVIRONMENT_GUIDANCE);
      expect(reconciled).toContain("Fix the queue.");
    }
  });

  it("recovers the delegated role after stripping a leading <host_environment> block", () => {
    const firstUserPrompt = taskPrompt(
      { task: "Team Coder: implement the route" },
      { preinjectedRootContext: `${hostXml}\n\n${workspace}` },
    );
    expect(stripLeadingHostEnvironment(`${hostBlock}\n\nTeam Coder: go`)).toBe("Team Coder: go");
    expect(
      recoveryRole(
        {
          firstUserPrompt,
          delegatedTaskId: NodeId.make("host-env-task"),
          title: "Implement the route",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        },
        DEFAULT_AGENT_ROLES,
        undefined,
      )?.id,
    ).toBe("coder");
  });
});

describe("filterReadOnlyDelegatedReceiptFiles", () => {
  const dirtyFiles = ["apps/server/src/dirty.ts", "packages/shared/src/untracked.ts"];

  it("suppresses phantom dirty-checkout files for read-only roles when the child made zero edits", () => {
    for (const role of ["inspector", "Inspector", "planner", "PLANNER", "review", "reviewer"]) {
      const result = filterReadOnlyDelegatedReceiptFiles({
        role,
        files: dirtyFiles,
        additions: 142,
        deletions: 37,
        turnItems: [
          { type: "command_execution", status: "completed" },
          { type: "dynamic_tool", status: "completed", toolName: "eccode__ec_ws_search" },
          { type: "dynamic_tool", status: "failed", toolName: "eccode__ec_ws_replace" },
          { type: "dynamic_tool", status: "running", toolName: "ec_ws_replace" },
        ],
      });
      expect(result).toEqual({
        files: [],
        additions: 0,
        deletions: 0,
        suppressed: true,
      });
    }

    // Prompt-inferred read-only roles without explicit role argument (e.g. loadHandoffContext).
    for (const prompt of [
      leafInspectorTaskPrompt("Survey workspace"),
      taskPrompt({ role: "planner", task: "Design slices" }),
      taskPrompt({ role: "reviewer" as "review", task: "Audit changes" }),
      taskPrompt({ role: "review", task: "Check PR" }),
    ]) {
      const result = filterReadOnlyDelegatedReceiptFiles({
        prompt,
        files: dirtyFiles,
        additions: 50,
        deletions: 10,
      });
      expect(result).toEqual({
        files: [],
        additions: 0,
        deletions: 0,
        suppressed: true,
      });
    }
  });

  it("preserves files when a read-only role actually performed file edits", () => {
    const withFileChange = filterReadOnlyDelegatedReceiptFiles({
      role: "reviewer",
      files: ["apps/server/src/fix.ts"],
      additions: 3,
      deletions: 1,
      turnItems: [{ type: "file_change", status: "completed" }],
    });
    expect(withFileChange).toEqual({
      files: ["apps/server/src/fix.ts"],
      additions: 3,
      deletions: 1,
      suppressed: false,
    });

    for (const toolName of ["ec_ws_replace", "eccode__ec_ws_replace"]) {
      const withWsReplace = filterReadOnlyDelegatedReceiptFiles({
        role: "planner",
        files: ["apps/server/src/fix.ts"],
        additions: 5,
        deletions: 2,
        turnItems: [{ type: "dynamic_tool", status: "completed", toolName }],
      });
      expect(withWsReplace).toEqual({
        files: ["apps/server/src/fix.ts"],
        additions: 5,
        deletions: 2,
        suppressed: false,
      });
    }
  });

  it("never suppresses files for non-read-only roles", () => {
    for (const role of ["coder", "implementation", "design", "designer", "general", undefined]) {
      const result = filterReadOnlyDelegatedReceiptFiles({
        role,
        prompt: "Implement the feature",
        files: dirtyFiles,
        additions: 20,
        deletions: 4,
        turnItems: [],
      });
      expect(result).toEqual({
        files: dirtyFiles,
        additions: 20,
        deletions: 4,
        suppressed: false,
      });
    }
  });
});

describe("specialist agent roles and read-only guardrails", () => {
  it("resolves all 9 SPECIALIST_AGENT_ROLE_IDS explicitly and via header-anchored prompts without prose false positives", () => {
    for (const roleId of SPECIALIST_AGENT_ROLE_IDS) {
      expect(resolveSpecialistRoleId(roleId)).toBe(roleId);
      expect(findDelegatedRole(DEFAULT_AGENT_ROLES, roleId)).toBeDefined();
      expect(resolveSpecialistRoleId(undefined, `[${roleId}] Execute assigned work.`)).toBe(roleId);
      expect(resolveSpecialistRoleId(undefined, "Inspect files.", `${roleId}: Audit module`)).toBe(
        roleId,
      );
    }

    // Configured coder role takes priority over specialist fallback for implementer.
    const configuredRoles = ALL_BUILT_IN_AGENT_ROLES.filter(
      (role) => role.id !== "implementer",
    ).map((role) =>
      role.id === "coder"
        ? {
            ...role,
            routineModelSelection: {
              instanceId: ProviderInstanceId.make("codex"),
              model: "gpt-5.4-mini",
            },
          }
        : role,
    );
    expect(findDelegatedRole(configuredRoles, "implementer")?.id).toBe("coder");
    expect(findDelegatedRole(configuredRoles, "implementer")?.routineModelSelection?.model).toBe(
      "gpt-5.4-mini",
    );

    const coder = configuredRoles.find((role) => role.id === "coder")!;
    expect(
      findDelegatedRole(
        [{ ...coder, id: "implementer", label: "Implementer", prompt: "Different brief" }, coder],
        "implementation",
      ),
    ).toBe(coder);

    const planner = configuredRoles.find((role) => role.id === "planner")!;
    const inspector = configuredRoles.find((role) => role.id === "inspector")!;
    const perf = { id: "performance-specialist", label: "Performance Inspector" };
    expect(
      findDelegatedRole(
        [{ id: "Planner", label: "Custom Planner", prompt: "Private Planner brief" }, planner],
        "planner",
      ),
    ).toBe(planner);
    expect(
      findDelegatedRole(
        [{ id: "Coder", label: "Custom Coder", prompt: "Private Coder brief" }, coder],
        "implementation",
      ),
    ).toBe(coder);
    expect(
      findDelegatedRole(
        [
          { id: "Inspector", label: "Custom Inspector", prompt: "Private Inspector brief" },
          inspector,
        ],
        "inspector",
      ),
    ).toBe(inspector);
    expect(
      findDelegatedRole(
        [
          {
            id: "Performance-Specialist",
            label: "Custom Performance",
            prompt: "Private Perf brief",
          },
          perf,
        ],
        "performance-specialist",
      ),
    ).toBe(perf);

    // Body prose mentioning a specialist role must never hijack an unspecified or general role.
    expect(
      resolveSpecialistRoleId(
        undefined,
        "Update docs.\n\nMention that a security reviewer will audit this later.",
      ),
    ).toBeUndefined();
    expect(
      resolveSpecialistRoleId(
        "general",
        "Coordinate the release.\n\nTeam Architect: optional note in body.",
      ),
    ).toBeUndefined();
  });

  it("never infers a custom role brief for Performance Inspector", () => {
    for (const role of [
      { id: "Performance-Specialist", label: "Custom" },
      { id: "custom", label: "Performance Specialist" },
    ]) {
      const prompt = taskPrompt(
        { task: "Performance Inspector: inspect allocations." },
        {
          roles: [{ ...role, prompt: "Custom private brief" }],
        },
      );
      expect(prompt).not.toContain("Custom private brief");
    }
  });

  it.each(["Performance Inspector", "performance-inspector", "performance-specialist"])(
    "recognizes %s only as an explicit role or anchored header",
    (name) => {
      expect(isReadOnlyDelegatedRole(name, undefined)).toBe(true);
      expect(isReadOnlyDelegatedRole(undefined, `[${name}] Profile the queue.`)).toBe(true);
      expect(isReadOnlyDelegatedRole("general", "Profile the queue.", `${name}: Queue`)).toBe(true);
      expect(isReadOnlyDelegatedRole(undefined, `Ask the ${name} later.`)).toBe(false);
      expect(isReadOnlyDelegatedRole(undefined, `Check the queue.\n${name}: follow-up`)).toBe(
        false,
      );
    },
  );

  it("advertises inspection tools instead of edit tools for the Performance Inspector", () => {
    const prompt = taskPrompt({ task: "Performance Inspector: Profile the queue." });
    expect(prompt).toContain("Read-only specialist");
    expect(prompt).not.toContain("Native -> eccode tools");
    const contract = ecAgentToolContractSection("performance-specialist");
    expect(contract).toContain("`ec_ws_map`");
    expect(contract).toContain("`ec_ws_symbols`");
    expect(prompt).not.toContain("- `ec_ws_replace`:");
    expect(prompt).not.toContain('action: "append"');
    expect(prompt).not.toContain("call ec_lesson_add");
    expect(prompt).not.toContain("call ec_build_hint");
  });

  it.each(["review", "research"] as const)(
    "persists the Performance Inspector role instead of the requested %s mode",
    (role) => {
      const prompt = taskPrompt({
        role,
        title: "Performance Inspector: Inspect the queue",
        task: "Look around.",
      });
      expect(delegatedRoleFromPrompt(prompt)).toBe("performance-specialist");
      expect(prompt).not.toContain("zero chat/scratchpad context");
    },
  );

  it("ignores role headers inside an injected brief when resolving the task header", () => {
    const brief = "<role_brief>\nImplementer: an example of what not to do.\n</role_brief>";
    expect(resolveSpecialistRoleId(undefined, `${brief}\n\nPerformance Inspector: Profile.`)).toBe(
      "performance-specialist",
    );
    expect(resolveSpecialistRoleId(undefined, `${brief}\n\nProfile the queue.`)).toBeUndefined();
  });

  it("enforces read-only guardrails and independent reviewer / verification role classification", () => {
    for (const readOnlyRole of [
      "architect",
      "researcher",
      "reviewer",
      "security-reviewer",
      "performance-specialist",
    ]) {
      expect(isReadOnlyDelegatedRole(readOnlyRole, undefined)).toBe(true);
    }
    for (const writableRole of [
      "implementer",
      "debugger",
      "test-engineer",
      "integration-specialist",
    ]) {
      expect(isReadOnlyDelegatedRole(writableRole, undefined)).toBe(false);
    }

    expect(isIndependentReviewerRole("reviewer")).toBe(true);
    expect(isIndependentReviewerRole("security-reviewer")).toBe(true);
    expect(isIndependentReviewerRole("test-engineer")).toBe(true);
    expect(isIndependentReviewerRole("implementer")).toBe(false);

    expect(isVerificationRole("reviewer")).toBe(true);
    expect(isVerificationRole("security-reviewer")).toBe(true);
    expect(isVerificationRole("test-engineer")).toBe(true);
    expect(isVerificationRole("debugger")).toBe(false);

    expect(isReviewRoundRole("review")).toBe(true);
    expect(isReviewRoundRole("reviewer")).toBe(true);
    expect(isReviewRoundRole("security-reviewer")).toBe(true);
    expect(isReviewRoundRole("test-engineer")).toBe(false);

    expect(readOnlySpecialistDelegationModes({})).toEqual({
      runtimeMode: "inherit",
      interactionMode: "plan",
    });

    const architectPrompt = taskPrompt({
      task: "[architect] Design the bounded module boundary.",
    });
    expect(architectPrompt).toContain("Read-only specialist");

    const securityReviewerPrompt = taskPrompt({
      role: "review",
      task: "[security-reviewer] Audit auth token handling.",
    });
    expect(securityReviewerPrompt).toContain("Read-only specialist");
  });

  it("explicit teammateId suppresses task-header role inference while keeping specialist guardrails", () => {
    const generalBrief = "General private instructions.\nKeep terminology aligned.";
    const reviewerDefaultBrief = ALL_BUILT_IN_AGENT_ROLES.find(
      (role) => role.id === "reviewer",
    )!.prompt!;
    const generalPrompt = taskPrompt(
      {
        teammateId: "general",
        role: "general",
        task: "Reviewer: check the terminology.",
      },
      {
        roles: [...DEFAULT_AGENT_ROLES, { id: "general", label: "General", prompt: generalBrief }],
        configuredRoleBrief: generalBrief,
      },
    );
    expect(generalPrompt).toContain(`<role_brief>\n${generalBrief}\n</role_brief>`);
    expect(generalPrompt).toContain(STANDING_CHILD_PREAMBLE);
    expect(generalPrompt).not.toContain(READ_ONLY_STANDING_CHILD_PREAMBLE);
    expect(generalPrompt).not.toContain("Act as the reviewer");
    expect(generalPrompt).not.toContain(reviewerDefaultBrief);
    expect(generalPrompt).not.toContain(
      "Independent read-only review with zero chat/scratchpad context",
    );

    const perfPrompt = taskPrompt({
      teammateId: "performance-specialist",
      role: "inspector",
      task: "Implement something.",
    });
    expect(perfPrompt).toContain("Act as the performance-specialist sub-agent");
    expect(perfPrompt).toContain("Read-only specialist role.");
    expect(perfPrompt).not.toContain("ec_ws_replace");
  });

  it.each([
    {
      assignedRole: "implementer",
      input: {
        teammateId: "coder",
        role: "implementation",
        title: "Reviewer: fix null guard",
        task: "Fix the bug.",
      },
      readOnly: false,
    },
    {
      assignedRole: "debugger",
      input: { teammateId: "debugger", role: "implementation", task: "[architect] Patch parser." },
      readOnly: false,
    },
    {
      assignedRole: "general",
      input: {
        teammateId: "general",
        role: "general",
        title: "Performance Inspector: queue",
        task: "Check config.",
      },
      readOnly: false,
    },
    {
      assignedRole: "implementer",
      input: {
        role: "implementation",
        resolvedSpecialistRole: "implementer",
        title: "Performance Inspector: fix queue",
        task: "Patch queue.",
      },
      readOnly: false,
    },
    {
      assignedRole: "design",
      input: { teammateId: "designer", role: "design", task: "Implementer: polish layout." },
      readOnly: true,
    },
    {
      assignedRole: "reviewer",
      input: { teammateId: "reviewer", role: "review", task: "Implementer: check diff." },
      readOnly: true,
    },
    {
      assignedRole: "performance-specialist",
      input: {
        teammateId: "performance-specialist",
        role: "inspector",
        task: "Implementer: check queue.",
      },
      readOnly: true,
    },
    {
      assignedRole: "reviewer",
      input: { role: "general", task: "Reviewer: check diff." },
      readOnly: true,
    },
  ] as const)("uses the $assignedRole standing preamble for $input.task", (row) => {
    const cold = localTaskLaunch(row.input);
    const preinjected = localTaskLaunch(row.input, {
      preinjectedRootContext:
        '<preinjected_workspace_context root="/repo">rules</preinjected_workspace_context>',
    });

    expect(cold.assignedRole).toBe(row.assignedRole);
    expect(preinjected.assignedRole).toBe(row.assignedRole);
    expect(cold.childMessage).toContain(
      row.readOnly ? READ_ONLY_STANDING_CHILD_PREAMBLE : STANDING_CHILD_PREAMBLE,
    );
    expect(cold.childMessage).not.toContain(
      row.readOnly ? STANDING_CHILD_PREAMBLE : READ_ONLY_STANDING_CHILD_PREAMBLE,
    );
    expect(preinjected.childMessage).toContain(
      row.readOnly
        ? READ_ONLY_PREINJECTED_STANDING_CHILD_PREAMBLE
        : PREINJECTED_STANDING_CHILD_PREAMBLE,
    );
    expect(preinjected.childMessage).not.toContain(
      row.readOnly
        ? PREINJECTED_STANDING_CHILD_PREAMBLE
        : READ_ONLY_PREINJECTED_STANDING_CHILD_PREAMBLE,
    );
  });

  it("keeps the planner prompt wrapper when role is planner even with a Performance Inspector title", () => {
    const plannerBrief = "Planner private instructions.\nMap atomic slices only.";
    for (const request of [
      {
        role: "planner" as const,
        title: "Performance Inspector",
        task: "Performance Inspector: plan the release.",
      },
      {
        teammateId: "planner",
        role: "planner" as const,
        title: "Performance Inspector",
        task: "Performance Inspector: plan the release.",
      },
    ]) {
      const prompt = taskPrompt(request, {
        roles: [
          ...ALL_BUILT_IN_AGENT_ROLES.map((role) =>
            role.id === "planner" ? { ...role, prompt: plannerBrief } : role,
          ),
          {
            id: "performance-specialist",
            label: "Performance Inspector",
            prompt: "Performance private brief.",
          },
        ],
        configuredRoleBrief: plannerBrief,
      });
      expect(prompt).toContain("Act as the planner sub-agent");
      expect(prompt).toContain(`<role_brief>\n${plannerBrief}\n</role_brief>`);
      expect(prompt).not.toContain("Act as the performance-specialist");
      expect(prompt).not.toContain("Performance private brief.");
    }
  });

  it("keeps the Performance Inspector wrapper when explicit Performance Inspector identity pairs with role planner", () => {
    for (const request of [
      {
        role: "planner" as const,
        resolvedSpecialistRole: "performance-specialist" as const,
        task: "Plan the allocation fix.",
      },
      {
        role: "planner" as const,
        teammateId: "performance-specialist",
        task: "Plan the allocation fix.",
      },
    ]) {
      const prompt = taskPrompt(request, {
        roles: DEFAULT_AGENT_ROLES,
      });
      expect(prompt).toContain("Act as the performance-specialist sub-agent");
      expect(prompt).toContain("Read-only specialist role.");
      expect(prompt).not.toContain(PLANNER_PROMPT_MARKER);
      expect(prompt).not.toContain("Act as the planner sub-agent");
      expect(prompt).not.toContain("record scoped atomic ec_checklist");
      expect(prompt).not.toContain("ec_ws_replace");
    }
  });
});

describe("delegatedRootContext adaptive filtering and reviewer independence", () => {
  it.effect(
    "omits <preinjected_team_state> in Mode A, scopes scratchpad to root/files, and strips hypotheses for independent reviewers",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const rootA = yield* fs.makeTempDirectoryScoped({ prefix: "ec-w3d-root-a-" });
          const rootB = yield* fs.makeTempDirectoryScoped({ prefix: "ec-w3d-root-b-" });
          yield* fs.writeFileString(path.join(rootA, "AGENTS.md"), "# Root A Instructions\n");

          const configLayer = Layer.succeedContext(
            yield* Layer.build(
              ServerConfig.layerTest(process.cwd(), { prefix: "ec-w3d-ctx-state-" }),
            ),
          );
          const telemetryLayer = Layer.succeedContext(
            yield* Layer.build(ExecutionTelemetryMonitor.ExecutionTelemetryMonitorLive),
          );
          const envLayer = Layer.mergeAll(NodeServices.layer, configLayer, telemetryLayer);

          yield* Effect.gen(function* () {
            const loader = createDelegatedRootContextLoader();
            const threadId = ThreadId.make("thread:w3d-ctx-filter");
            const scope = yield* teamScratchpadScope(threadId);
            const monitor = yield* ExecutionTelemetryMonitor.ExecutionTelemetryMonitor;

            // 1. Mode A (native, no capabilities, empty state) omits <preinjected_team_state>.
            const modeA = yield* loadPreinjectedRootContext(loader, {
              root: rootA,
              task: "Fix typo in src/auth.ts",
              teamScope: scope,
              adaptiveDecision: {
                requestedMode: "auto",
                resolvedMode: "native",
                rationaleSummary: "Simple single-file edit",
                reasonCodes: ["simple_edit"],
                activatedCapabilities: [],
                maxParallelAgents: 1,
                usageSaverMode: "balanced",
                decidedAt: "2026-11-24T00:00:00.000Z",
              },
            });
            expect(modeA).toBeDefined();
            expect(modeA).toContain("# Root A Instructions");
            expect(modeA).not.toContain("<preinjected_team_state");

            // Seed checklist with objective criteria, structured scratchpad entries, and a receipt.
            yield* mutateTeamChecklist(scope, {
              action: "set",
              items: [
                {
                  id: "item-auth",
                  text: "Harden token validation",
                  status: "in_progress",
                  files: ["src/auth.ts"],
                  verifyCmd: "vp test run src/auth.test.ts",
                  acceptanceCriteria: "Reject expired signatures with 401",
                  baseSha: "1111111111111111111111111111111111111111",
                },
              ],
            });
            yield* mutateTeamScratchpad(scope, {
              action: "append",
              kind: "verified_fact",
              heading: "Auth middleware verifies Ed25519 signature",
              note: "Confirmed in src/auth.ts L42 via unit test run.",
              author: "coder",
              root: rootA,
              files: ["src/auth.ts"],
            });
            yield* mutateTeamScratchpad(scope, {
              action: "append",
              kind: "hypothesis",
              heading: "Peer coder guess",
              note: "UNVERIFIED_HYPOTHESIS_LEAK: I think token expiry is already handled.",
              author: "coder",
              root: rootA,
              files: ["src/auth.ts"],
            });
            yield* mutateTeamScratchpad(scope, {
              action: "append",
              kind: "handoff",
              heading: "Peer coder conclusion",
              note: "UNVERIFIED_HANDOFF_LEAK: Everything looks safe to ship.",
              author: "coder",
              root: rootA,
              files: ["src/auth.ts"],
            });
            yield* mutateTeamScratchpad(scope, {
              action: "append",
              kind: "verified_fact",
              heading: "Unrelated repo fact",
              note: "OTHER_ROOT_FACT_SHOULD_NOT_LEAK",
              author: "coder",
              root: rootB,
              files: ["src/other.ts"],
            });
            yield* recordTeamCompletionReceipt(scope, {
              id: "rcpt-auth-1",
              taskId: NodeId.make("node:w3d-coder-1"),
              childThreadId: ThreadId.make("thread:w3d-coder-1"),
              ownerRole: "coder",
              checklistItemId: "item-auth",
              baseSha: "1111111111111111111111111111111111111111",
              headSha: "2222222222222222222222222222222222222222",
              root: rootA,
              files: ["src/auth.ts"],
              additions: 12,
              deletions: 3,
              status: "passed",
              checks: [
                {
                  source: "test",
                  exitCode: 0,
                  errorCount: 0,
                  warningCount: 0,
                  summary: "4/4 passed",
                },
              ],
              completedAt: "2026-11-24T00:00:00.000Z",
            });

            // 2. Independent reviewer receives objective checklist criteria and receipts only,
            //    with all scratchpad notes (including verified_fact, hypotheses, handoffs, and
            //    unrelated-root entries) stripped for strict zero-chat-context isolation.
            const reviewerCtx = yield* loadPreinjectedRootContext(loader, {
              root: rootA,
              task: "Audit src/auth.ts token verification",
              delegatedRole: "security-reviewer",
              teamScope: scope,
              adaptiveDecision: {
                requestedMode: "auto",
                resolvedMode: "team",
                rationaleSummary: "Security audit requires independent team review",
                reasonCodes: ["security_audit"],
                activatedCapabilities: ["scratchpad", "checklist", "team"],
                maxParallelAgents: 3,
                usageSaverMode: "balanced",
                decidedAt: "2026-11-24T00:00:00.000Z",
              },
            });
            expect(reviewerCtx).toBeDefined();
            expect(reviewerCtx).toContain("<preinjected_team_state>");
            expect(reviewerCtx).toContain(
              "all scratchpad notes and peer prose omitted for independent review",
            );
            expect(reviewerCtx).not.toContain("Auth middleware verifies Ed25519 signature");
            expect(reviewerCtx).toContain("verifyCmd=vp test run src/auth.test.ts");
            expect(reviewerCtx).toContain("acceptanceCriteria=Reject expired signatures with 401");
            expect(reviewerCtx).toContain("Verification Receipts:");
            expect(reviewerCtx).toContain("test:exit=0,err=0");
            expect(reviewerCtx).not.toContain("UNVERIFIED_HYPOTHESIS_LEAK");
            expect(reviewerCtx).not.toContain("UNVERIFIED_HANDOFF_LEAK");
            expect(reviewerCtx).not.toContain("OTHER_ROOT_FACT_SHOULD_NOT_LEAK");

            const snapshot = yield* monitor.getSnapshot(threadId);
            expect(snapshot.contextInjectionBytes).toBeGreaterThan(0);
          }).pipe(Effect.provide(envLayer));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("WorkspaceRunState stall detection and telemetry forwarding", () => {
  it.effect(
    "detects repeated unproductive read/search loops, resets on progress, and forwards read telemetry",
    () =>
      Effect.gen(function* () {
        const testLayer = Layer.mergeAll(
          ExecutionTelemetryMonitor.ExecutionTelemetryMonitorLive,
          WorkspaceRunState.WorkspaceRunState.layerTest(),
        );
        yield* Effect.gen(function* () {
          const monitor = yield* ExecutionTelemetryMonitor.ExecutionTelemetryMonitor;
          const store = yield* WorkspaceRunState.resolveWorkspaceRunState();
          const runKey = "thread:w3d-stall::run:1";
          const threadId = ThreadId.make("thread:w3d-stall");
          const canonicalRoot = "/repo/w3d";

          // First read is fresh; repeats increment stall counter & forward telemetry.
          const firstCheck = store.checkReadSlice({
            runKey,
            threadId,
            canonicalRoot,
            relPath: "src/app.ts",
            displayPath: "src/app.ts",
            startLine: 1,
            endLine: 50,
            fileSignature: "sig-1",
          });
          expect(firstCheck.deduplicated).toBe(false);
          store.recordReadSlice({
            runKey,
            threadId,
            canonicalRoot,
            relPath: "src/app.ts",
            displayPath: "src/app.ts",
            startLine: 1,
            endLine: 50,
            fileSignature: "sig-1",
          });
          expect(store.getRunStallStatus(runKey).stalled).toBe(false);

          // 3 consecutive deduplicated repeats reach the stall warning threshold.
          const dup1 = store.checkReadSlice({
            runKey,
            threadId,
            canonicalRoot,
            relPath: "src/app.ts",
            displayPath: "src/app.ts",
            startLine: 1,
            endLine: 50,
            fileSignature: "sig-1",
          });
          expect(dup1.deduplicated).toBe(true);
          const dup2 = store.checkReadSlice({
            runKey,
            threadId,
            canonicalRoot,
            relPath: "src/app.ts",
            displayPath: "src/app.ts",
            startLine: 1,
            endLine: 50,
            fileSignature: "sig-1",
          });
          expect(dup2.deduplicated).toBe(true);
          const dup3 = store.checkReadSlice({
            runKey,
            threadId,
            canonicalRoot,
            relPath: "src/app.ts",
            displayPath: "src/app.ts",
            startLine: 1,
            endLine: 50,
            fileSignature: "sig-1",
          });
          expect(dup3.deduplicated).toBe(true);
          if (dup3.deduplicated) {
            expect(dup3.stub).toContain("stall_warning");
          }
          const warnStatus = store.getRunStallStatus(runKey);
          expect(warnStatus.stalled).toBe(false);
          expect(warnStatus.consecutiveUnproductiveActions).toBe(3);
          expect(warnStatus.warning).toContain("stall_warning");

          // Repeat identical searches until block threshold (6 consecutive unproductive actions).
          store.recordSearchAction({
            runKey,
            threadId,
            canonicalRoot,
            query: "findAuth",
            path: "src",
          });
          for (let i = 0; i < 6; i += 1) {
            store.recordSearchAction({
              runKey,
              threadId,
              canonicalRoot,
              query: "findAuth",
              path: "src",
            });
          }
          const blocked = store.getRunStallStatus(runKey);
          expect(blocked.stalled).toBe(true);
          expect(blocked.consecutiveUnproductiveActions).toBeGreaterThanOrEqual(6);
          expect(blocked.warning).toContain("stall_warning");
          expect(blocked.reason).toContain("Detected unproductive stall loop");

          // Productive new read resets the stall counter.
          store.recordReadSlice({
            runKey,
            threadId,
            canonicalRoot,
            relPath: "src/other.ts",
            displayPath: "src/other.ts",
            startLine: 1,
            endLine: 20,
            fileSignature: "sig-2",
          });
          const afterProgress = store.getRunStallStatus(runKey);
          expect(afterProgress.stalled).toBe(false);
          expect(afterProgress.consecutiveUnproductiveActions).toBe(0);

          const snapshot = yield* monitor.getSnapshot(threadId);
          expect(snapshot.deduplicatedReadCount).toBeGreaterThanOrEqual(3);
        }).pipe(Effect.provide(testLayer));
      }),
  );
});
