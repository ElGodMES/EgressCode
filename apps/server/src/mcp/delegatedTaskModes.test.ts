import { ProviderInstanceId } from "@egresscode/contracts";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "@effect/vitest";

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

describe("delegatedTaskModes leaf Inspector", () => {
  it("marks leaf Inspector prompts and permits only read-only ec_scratchpad access", () => {
    const prompt = taskPrompt({ task: "Find MAX_WALK_ENTRIES", role: "inspector" });
    expect(prompt.startsWith(LEAF_INSPECTOR_PROMPT_MARKER)).toBe(true);
    expect(prompt).toBe(leafInspectorTaskPrompt("Find MAX_WALK_ENTRIES"));
    expect(prompt).toContain("path:line");
    expect(prompt).toContain("delegate_task");
    expect(prompt).toContain("Do not delegate further");
    expect(prompt).toContain('ec_scratchpad (action: "read" only)');
    expect(prompt).toContain('ec_scratchpad with action: "read" only');
    expect(prompt).toContain("ec_scratchpad (append/write/clear)");
    expect(prompt).toContain("ec_checklist");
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
