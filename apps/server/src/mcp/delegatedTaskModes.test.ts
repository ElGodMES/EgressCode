import { DEFAULT_AGENT_ROLES, NodeId, ProviderInstanceId } from "@egresscode/contracts";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "@effect/vitest";

import { recoveryRole } from "../orchestration-v2/subagentUsageLimitFallback.ts";
import {
  delegatedRoleFromPrompt,
  isLeafInspectorPrompt,
  isPlannerPrompt,
  leafInspectorDelegationModes,
  leafInspectorDelegationRefused,
  leafInspectorTaskPrompt,
  LEAF_INSPECTOR_PROMPT_MARKER,
  PREINJECTED_ROOT_CONTEXT_GUIDANCE,
  PLANNER_PROMPT_MARKER,
  plannerDelegationModes,
  resolveRuntimeMode,
  STANDING_CHILD_PREAMBLE,
  taskPrompt,
} from "./delegatedTaskModes.ts";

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
    expect(workerNoCtx).toBe(
      `Act as the implementation sub-agent for this task.\n\n${STANDING_CHILD_PREAMBLE}\n\nUpdate service`,
    );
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
    expect(workerWithCtx).toContain(PREINJECTED_ROOT_CONTEXT_GUIDANCE);
    expect(workerWithCtx).toContain("AGENTS.md");
    expect(workerWithCtx).toContain("ec_lesson_read");
    expect(workerWithCtx).toContain(sampleContext);
    expect(workerWithCtx.endsWith("\n\nUpdate service")).toBe(true);
    expect(delegatedRoleFromPrompt(workerWithCtx)).toBe("implementation");
    expect(isLeafInspectorPrompt(workerWithCtx)).toBe(false);

    const generalWithCtx = taskPrompt(
      { task: "Survey workspace" },
      { preinjectedRootContext: sampleContext },
    );
    expect(generalWithCtx.startsWith(STANDING_CHILD_PREAMBLE)).toBe(true);
    expect(generalWithCtx).toContain(PREINJECTED_ROOT_CONTEXT_GUIDANCE);
    expect(generalWithCtx).toContain(sampleContext);
    expect(generalWithCtx.endsWith("\n\nSurvey workspace")).toBe(true);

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

it("marks Planner prompts and anchors both restricted role markers to the first line", () => {
  const planner = taskPrompt({ task: "Plan the work", role: "planner" });
  expect(isPlannerPrompt(planner)).toBe(true);
  expect(delegatedRoleFromPrompt(`Ultrathink:\r\n${planner}`)).toBe("planner");
  expect(planner).toContain('role: "inspector"');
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
    const expectedBrief = DEFAULT_AGENT_ROLES.find((candidate) => candidate.id === roleId)!.prompt!;
    const prompt = taskPrompt(
      { role, task: "Verify target module." },
      { roles: DEFAULT_AGENT_ROLES },
    );
    expect(prompt).toContain(expectedBrief);
    expect(delegatedRoleFromPrompt(prompt)).toBe(role);
  }

  const customRoles = DEFAULT_AGENT_ROLES.map((role) =>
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
