import {
  type ModelSelection,
  OrchestratorMcpFailure,
  type OrchestratorMcpDelegateTaskInput,
  type OrchestratorMcpInteractionMode,
  type OrchestratorMcpRuntimeMode,
  type ProviderInteractionMode,
  type RuntimeMode,
} from "@egresscode/contracts";
import * as Effect from "effect/Effect";

/** How much a runtime mode allows, narrowest first. */
export function runtimeModeRank(mode: RuntimeMode): number {
  switch (mode) {
    case "approval-required":
      return 0;
    case "auto-accept-edits":
      return 1;
    case "auto":
      return 2;
    case "full-access":
      return 3;
  }
}

/** How much an interaction mode allows: plan, then default. */
export function interactionModeRank(mode: ProviderInteractionMode): number {
  return mode === "plan" ? 0 : 1;
}

/**
 * The mode a child runs at: the one asked for, never broader than its parent's.
 * An inherited mode the target provider does not offer steps down to the
 * broadest one it does; an explicitly requested one is refused instead.
 */
export function resolveRuntimeMode(
  parentMode: RuntimeMode,
  requested: OrchestratorMcpRuntimeMode | undefined,
  target?: {
    readonly modelSelection: ModelSelection;
    readonly supportedRuntimeModes: ReadonlyArray<RuntimeMode> | undefined;
  },
): Effect.Effect<RuntimeMode, OrchestratorMcpFailure> {
  const inherited = requested === undefined || requested === "inherit";
  const resolved = inherited ? parentMode : requested;
  if (runtimeModeRank(resolved) > runtimeModeRank(parentMode)) {
    return Effect.fail(
      new OrchestratorMcpFailure({
        code: "runtime_mode_escalation_denied",
        message: `Child runtime mode ${resolved} is broader than parent mode ${parentMode}.`,
      }),
    );
  }
  const supported = target?.supportedRuntimeModes;
  if (supported === undefined || supported.length === 0 || supported.includes(resolved)) {
    return Effect.succeed(resolved);
  }
  if (!inherited) {
    return Effect.fail(
      new OrchestratorMcpFailure({
        code: "invalid_request",
        message: `Provider ${target?.modelSelection.instanceId} does not offer runtime mode ${resolved}, so it would run as approval-required. Use one of: ${supported.join(", ")}.`,
      }),
    );
  }
  return Effect.succeed(
    supported
      .filter((mode) => runtimeModeRank(mode) <= runtimeModeRank(resolved))
      .toSorted((left, right) => runtimeModeRank(right) - runtimeModeRank(left))[0] ??
      "approval-required",
  );
}

/** The same, for interaction modes. */
export function resolveInteractionMode(
  parentMode: ProviderInteractionMode,
  requested: OrchestratorMcpInteractionMode | undefined,
): Effect.Effect<ProviderInteractionMode, OrchestratorMcpFailure> {
  const resolved = requested === undefined || requested === "inherit" ? parentMode : requested;
  return interactionModeRank(resolved) > interactionModeRank(parentMode)
    ? Effect.fail(
        new OrchestratorMcpFailure({
          code: "interaction_mode_escalation_denied",
          message: `Child interaction mode ${resolved} is broader than parent mode ${parentMode}.`,
        }),
      )
    : Effect.succeed(resolved);
}

export const STANDING_CHILD_PREAMBLE = `Before editing, call ec_lesson_read for the root named in the task, or the thread workspace when none is named. Read that root's AGENTS.md. Read the \`.agents/skills/<name>/SKILL.md\` whose description matches the task. Follow them. After a user correction, a failed approach, or a review finding that would recur, call ec_lesson_add on that root. A clean success writes no lesson. Before a cargo build, release.js, mini-release, or stage-deploy, call ec_build_hint on that folder with the files the build reads or writes. When clear is false, report the hint links to the user and wait. Do not build.`;

/** Server marker persisted on leaf Inspector delegated-task prompts for lineage guardrails. */
export const LEAF_INSPECTOR_PROMPT_MARKER = "[[egresscode:leaf-inspector:v1]]";

const INSPECTOR_STANDING_PREAMBLE = `Call ec_lesson_read for the root named in the task, or the thread workspace when none is named, and read that root's AGENTS.md for context only. Do not call ec_lesson_add, ec_build_hint, ec_scratchpad, or ec_checklist. Do not edit files or start builds.`;

const LEAF_INSPECTOR_TOOL_GUARDRAIL = `You are a leaf Inspector delegate (read-only). Use ec_ws_map, ec_ws_search, ec_ws_symbols, ec_ws_read, ec_ws_recent, and ec_lesson_read only. You may run at most one bounded shell command when ec_ws_* cannot answer. Never call delegate_task, task_status, task_cancel, orchestrator_capabilities, ec_thread_launch, create_threads, ec_thread_send, ec_scratchpad, ec_checklist, ec_lesson_add, ec_build_hint, preview_*, device_*, or any tool that writes. Do not delegate further.`;

const LEAF_INSPECTOR_HANDOFF = `Finish with a synthesized evidence brief for the parent (not raw search dumps): up to 5 findings, each with absolute path:line, a one-line evidence quote, and what was checked; then unresolved questions and coverage limits (roots/paths searched, truncation, index fallback). Keep verbose tool output in this child context only.`;

export function isLeafInspectorPrompt(prompt: string): boolean {
  return prompt.includes(LEAF_INSPECTOR_PROMPT_MARKER);
}

export function leafInspectorDelegationRefused(
  input: Pick<OrchestratorMcpDelegateTaskInput, "role" | "isolation">,
  context: {
    readonly callerIsLeafInspector: boolean;
    readonly activeLeafInspectorChildCount: number;
  },
): string | undefined {
  if (input.role !== "inspector") return undefined;
  if (context.callerIsLeafInspector) {
    return "Leaf Inspector delegates cannot call delegate_task.";
  }
  if (input.isolation === "worktree") {
    return 'Leaf Inspector delegation uses the parent checkout. Omit isolation or use "shared".';
  }
  if (context.activeLeafInspectorChildCount > 0) {
    return "This thread already has an active leaf Inspector delegate. Wait for it to finish or cancel it before starting another.";
  }
  return undefined;
}

/**
 * Inherit, so resolveRuntimeMode can step down when the Inspector provider
 * does not offer the parent's mode. An explicit copy of that mode is refused.
 */
export function leafInspectorDelegationModes(): Pick<
  OrchestratorMcpDelegateTaskInput,
  "runtimeMode" | "interactionMode"
> {
  return {
    runtimeMode: "inherit",
    interactionMode: "inherit",
  };
}

function leafInspectorTaskPrompt(input: OrchestratorMcpDelegateTaskInput): string {
  return `${LEAF_INSPECTOR_PROMPT_MARKER}

Act as the Inspector leaf sub-agent for this task.

${LEAF_INSPECTOR_TOOL_GUARDRAIL}

${INSPECTOR_STANDING_PREAMBLE}

${LEAF_INSPECTOR_HANDOFF}

${input.task}`;
}

/** The task as its child receives it, with the role the caller asked for. */
export function taskPrompt(input: OrchestratorMcpDelegateTaskInput): string {
  if (input.role === "inspector") return leafInspectorTaskPrompt(input);
  return input.role === undefined || input.role === "general"
    ? `${STANDING_CHILD_PREAMBLE}\n\n${input.task}`
    : `Act as the ${input.role} sub-agent for this task.\n\n${STANDING_CHILD_PREAMBLE}\n\n${input.task}`;
}
