import {
  type AgentRole,
  type ModelSelection,
  OrchestratorMcpFailure,
  type OrchestratorMcpDelegateTaskInput,
  type OrchestratorMcpInteractionMode,
  type OrchestratorMcpRuntimeMode,
  type ProviderInteractionMode,
  type RuntimeMode,
} from "@egresscode/contracts";
import {
  delegatedRoleFromPrompt,
  isLeafInspectorPrompt,
  isPlannerPrompt,
  LEAF_INSPECTOR_PROMPT_MARKER,
  PLANNER_PROMPT_MARKER,
} from "@egresscode/shared/delegatedPrompt";
import * as Effect from "effect/Effect";

export {
  delegatedRoleFromPrompt,
  isLeafInspectorPrompt,
  isPlannerPrompt,
  LEAF_INSPECTOR_PROMPT_MARKER,
  PLANNER_PROMPT_MARKER,
};

export function findDelegatedRole(roles: ReadonlyArray<AgentRole>, explicit: string | undefined) {
  if (explicit === undefined) return undefined;
  return (
    roles.find((role) => role.id.toLowerCase() === explicit) ??
    roles.find((role) => role.label.toLowerCase() === explicit) ??
    roles.find(
      (role) =>
        (role.id === "coder" && explicit === "implementation") ||
        (role.id === "designer" && explicit === "design") ||
        (role.id === "reviewer" && explicit === "review"),
    )
  );
}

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
  options?: {
    readonly clampToCeiling?: boolean | undefined;
  },
): Effect.Effect<RuntimeMode, OrchestratorMcpFailure> {
  const inherited = requested === undefined || requested === "inherit";
  const clamp = inherited || options?.clampToCeiling === true;
  const candidate = inherited ? parentMode : requested;
  let resolved = candidate;
  if (runtimeModeRank(candidate) > runtimeModeRank(parentMode)) {
    if (!clamp) {
      return Effect.fail(
        new OrchestratorMcpFailure({
          code: "runtime_mode_escalation_denied",
          message: `Child runtime mode ${candidate} is broader than parent mode ${parentMode}.`,
        }),
      );
    }
    resolved = parentMode;
  }
  const supported = target?.supportedRuntimeModes;
  if (supported === undefined || supported.length === 0 || supported.includes(resolved)) {
    return Effect.succeed(resolved);
  }
  if (!clamp) {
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
  options?: {
    readonly clampToCeiling?: boolean | undefined;
  },
): Effect.Effect<ProviderInteractionMode, OrchestratorMcpFailure> {
  const inherited = requested === undefined || requested === "inherit";
  const clamp = inherited || options?.clampToCeiling === true;
  const candidate = inherited ? parentMode : requested;
  if (interactionModeRank(candidate) > interactionModeRank(parentMode)) {
    if (!clamp) {
      return Effect.fail(
        new OrchestratorMcpFailure({
          code: "interaction_mode_escalation_denied",
          message: `Child interaction mode ${candidate} is broader than parent mode ${parentMode}.`,
        }),
      );
    }
    return Effect.succeed(parentMode);
  }
  return Effect.succeed(candidate);
}

export const STANDING_CHILD_PREAMBLE = `Before editing, call ec_lesson_read for the root named in the task, or the thread workspace when none is named. Read that root's AGENTS.md. Read the \`.agents/skills/<name>/SKILL.md\` whose description matches the task. Follow them. After a user correction, a failed approach, or a review finding that would recur, call ec_lesson_add on that root. A clean success writes no lesson. Before a cargo build, release.js, mini-release, or stage-deploy, call ec_build_hint on that folder with the files the build reads or writes. When clear is false, report the hint links to the user and wait. Do not build.`;

export const PREINJECTED_STANDING_CHILD_PREAMBLE = `Workspace context is pre-injected for this task; do not spend cold-start turns re-reading that root's AGENTS.md, .agents/skills/<name>/SKILL.md, or calling ec_lesson_read unless you need lines past a truncated slice, a matching SKILL.md body that was not inlined, or a different workspace root. After a user correction, a failed approach, or a review finding that would recur, call ec_lesson_add on that root. A clean success writes no lesson. Before a cargo build, release.js, mini-release, or stage-deploy, call ec_build_hint on that folder with the files the build reads or writes. When clear is false, report the hint links to the user and wait. Do not build.`;

export const DEFAULT_MAX_ACTIVE_LEAF_INSPECTORS_PER_THREAD = 3;

const INSPECTOR_STANDING_PREAMBLE = `Call ec_lesson_read for the root named in the task, or the thread workspace when none is named, and read that root's AGENTS.md for context only; you may also call ec_scratchpad or ec_checklist with action: "read" only for shared context. Do not call ec_lesson_add, ec_build_hint, ec_scratchpad (append/write/clear), or ec_checklist (add_item/update_item/remove_item/set/add/update/clear). Do not edit files or start builds.`;

const INSPECTOR_PREINJECTED_STANDING_PREAMBLE = `You may call ec_scratchpad or ec_checklist with action: "read" only for shared context. Do not call ec_lesson_add, ec_build_hint, ec_scratchpad (append/write/clear), or ec_checklist (add_item/update_item/remove_item/set/add/update/clear). Do not edit files or start builds.`;

const LEAF_INSPECTOR_TOOL_GUARDRAIL = `You are a leaf Inspector delegate (read-only); your MCP tool list is trimmed to your core read surface: ec_ws_map, ec_ws_search, ec_ws_symbols, ec_ws_read, ec_ws_recent, ec_lesson_read, ec_lesson_search, ec_scratchpad (action: "read" only), and ec_checklist (action: "read" only). Run at most one bounded shell command when ec_ws_* cannot answer. PR, issue, CI, preview, theme, and workbench MCP tools are omitted. Never call delegate_task, thread/task control, or write tools. Server read cap: soft wrap-up warning at 18 calls / 2,000 lines; hard block past 25 calls / 3,000 lines. Do not delegate further.`;

const PLANNER_TOOL_SURFACE_GUARDRAIL = `Initial MCP tools: ec_ws_*, ec_lesson_*, ec_scratchpad, ec_checklist, ec_build_hint, delegate_task, task_status. PR, issue, CI, preview, theme, and workbench tools are omitted up front; use tool_search when deferred.`;

const INSPECTOR_TOOL_MAP = [
  "Native -> eccode tools (`eccode.*`):",
  "- Search -> `eccode.ec_ws_search` (limit=20, context_lines=1 (<=5), cursor: string, [kind name Lstart-Lend] spans).",
  "- Read -> `eccode.ec_ws_read` (<=6 slices/call, max_lines<=200 (default 120, 600-line batch cap), { path, symbol, context_lines? }, force: true bypasses dedup, omit `<line>| `).",
  "- Tree/symbols/recent -> `eccode.ec_ws_map`, `eccode.ec_ws_symbols`, `eccode.ec_ws_recent`.",
  '- Shared context -> `eccode.ec_scratchpad` (`action: "read"` only).',
].join("\n");

const PLANNER_TOOL_MAP = [
  "Native -> eccode tools (`eccode.*`):",
  '- Survey -> `delegate_task` (`role: "inspector"`, `title`, `mode: "wait"`), `task_status`.',
  '- Plan -> `ec_checklist`, `ec_scratchpad` (`action: "append"`), `ec_build_hint`.',
  "- Search -> `ec_ws_search` (limit=20, context_lines=1 (<=5), cursor: string, [kind name Lstart-Lend]).",
  "- Read -> `ec_ws_read` (<=6 slices/call, max_lines<=200 (120 def, 600 batch), { path, symbol, context_lines? }, force: true).",
].join("\n");

const CODER_TOOL_MAP = [
  "Native -> eccode tools (`eccode.*`):",
  "- `ec_ws_search`: limit=20, context_lines=1 (<=5), cursor: string, [kind name Lstart-Lend].",
  "- `ec_ws_read`: <=6 slices/call, max_lines<=200 (120 def/600 batch), {path,symbol,context_lines?}, force: true.",
  "- `ec_ws_replace`: multi-line, omit `<line>| `.",
  "- `ec_verify`, `ec_diff` (paths, cursor: string).",
  '- `ec_scratchpad` (`action: "append"`), `ec_checklist`, `ec_build_hint`.',
].join("\n");

const REVIEWER_TOOL_MAP = [
  "Native -> eccode tools (`eccode.*`):",
  "- `ec_diff` (paths, cursor: string), `ec_verify`/`ec_verify_diff`.",
  "- `ec_ws_search`: limit=20, context_lines=1 (<=5), cursor: string, [kind name Lstart-Lend].",
  "- `ec_ws_read`: <=6 slices/call, max_lines<=200 (120 def/600 batch), {path,symbol,context_lines?}, force: true.",
  '- `ec_scratchpad` ("read"/"append").',
].join("\n");

const LEAF_INSPECTOR_HANDOFF = `Finish with a synthesized evidence brief for the parent (not raw search dumps): up to 5 findings, each with absolute path:line, a one-line evidence quote, and what was checked; then unresolved questions and coverage limits (roots/paths searched, truncation, index fallback). Keep verbose tool output in this child context only.`;

export const PREINJECTED_ROOT_CONTEXT_GUIDANCE = `Workspace context for the target root is pre-injected below. Do not spend cold-start turns re-reading that root's AGENTS.md, listing .agents/skills, or calling ec_lesson_read for that pre-injected root unless reading lines past a truncated slice, reading a matching SKILL.md body that was not inlined, or inspecting a different workspace root.`;

export interface DelegatedTaskPromptOptions {
  readonly preinjectedRootContext?: string | undefined;
  readonly handoffContext?: string | undefined;
  readonly roles?: ReadonlyArray<AgentRole> | undefined;
}

export function leafInspectorLimitMessage(maxActiveLeafInspectors: number): string {
  return `This thread has reached its limit of ${maxActiveLeafInspectors} active leaf Inspector delegates. Wait for one to finish or cancel it before starting another.`;
}

export function leafInspectorDelegationRefused(
  input: Pick<OrchestratorMcpDelegateTaskInput, "role" | "isolation">,
  context?: {
    readonly callerIsLeafInspector: boolean;
    readonly activeLeafInspectorChildCount: number;
    readonly maxActiveLeafInspectors?: number;
  },
): string | undefined {
  if (input.role !== "inspector") return undefined;
  if (context?.callerIsLeafInspector === true) {
    return "Leaf Inspector delegates cannot call delegate_task.";
  }
  if (input.isolation === "worktree") {
    return 'Leaf Inspector delegation uses the parent checkout. Omit isolation or use "shared".';
  }
  const maxActiveLeafInspectors =
    context?.maxActiveLeafInspectors ?? DEFAULT_MAX_ACTIVE_LEAF_INSPECTORS_PER_THREAD;
  if ((context?.activeLeafInspectorChildCount ?? 0) >= maxActiveLeafInspectors) {
    return leafInspectorLimitMessage(maxActiveLeafInspectors);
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

export function plannerDelegationModes(
  input: Pick<OrchestratorMcpDelegateTaskInput, "role" | "runtimeMode" | "interactionMode">,
) {
  return { runtimeMode: input.runtimeMode ?? "inherit", interactionMode: "plan" as const };
}

/**
 * Default delegated Reviewers to full-access/default so review verification
 * tools (`ec_verify`, `ec_verify_diff`) succeed on Round 1, while clamping
 * defaulted modes to the parent ceiling and stepping down across narrower
 * target provider modes. Explicit non-"inherit" caller modes remain strict.
 */
export function reviewerDelegationModes(
  input: Pick<OrchestratorMcpDelegateTaskInput, "runtimeMode" | "interactionMode">,
): {
  readonly runtimeMode: OrchestratorMcpRuntimeMode;
  readonly interactionMode: OrchestratorMcpInteractionMode;
  readonly clampRuntimeMode: boolean;
  readonly clampInteractionMode: boolean;
} {
  const defaultRuntime = input.runtimeMode === undefined || input.runtimeMode === "inherit";
  const defaultInteraction =
    input.interactionMode === undefined || input.interactionMode === "inherit";
  return {
    runtimeMode: defaultRuntime ? "full-access" : input.runtimeMode,
    interactionMode: defaultInteraction ? "default" : input.interactionMode,
    clampRuntimeMode: defaultRuntime,
    clampInteractionMode: defaultInteraction,
  };
}

export function restrictedDelegateTaskDenial(
  callerRole: string | undefined,
  input: {
    readonly role?: unknown;
    readonly isolation?: unknown;
    readonly target?: { readonly environmentId?: unknown } | undefined;
  },
): OrchestratorMcpFailure | undefined {
  const message =
    callerRole === "inspector"
      ? "Leaf Inspector delegates cannot call delegate_task."
      : callerRole === "planner" &&
          (input.role !== "inspector" ||
            input.isolation === "worktree" ||
            input.target?.environmentId !== undefined)
        ? "Planner delegates can only delegate to a local leaf Inspector in the shared checkout."
        : undefined;
  return message === undefined
    ? undefined
    : new OrchestratorMcpFailure({ code: "capability_denied", message });
}

const PREINJECTED_CONTEXT_TAG_RE = /^<preinjected_workspace_context\s+root=/m;
const PREINJECTED_CONTEXT_OPTION_TAG_RE = /^<preinjected_workspace_context\b/m;

function validPreinjectedRootContext(
  options: DelegatedTaskPromptOptions | undefined,
): string | undefined {
  const context = options?.preinjectedRootContext?.trim();
  return context !== undefined && PREINJECTED_CONTEXT_OPTION_TAG_RE.test(context)
    ? context
    : undefined;
}

function formatPreinjectedContextBlock(options: DelegatedTaskPromptOptions | undefined): string {
  const context = validPreinjectedRootContext(options);
  return context !== undefined ? `\n\n${PREINJECTED_ROOT_CONTEXT_GUIDANCE}\n\n${context}` : "";
}

export function formatHandoffContext(handoffContext: string): string {
  return `<handoff_context chars="${handoffContext.length}">\n${handoffContext}\n</handoff_context>`;
}

function formatDelegatedPromptContext(options: DelegatedTaskPromptOptions | undefined): string {
  const workspace = formatPreinjectedContextBlock(options);
  return options?.handoffContext === undefined || options.handoffContext.length === 0
    ? workspace
    : `${workspace}\n\n${formatHandoffContext(options.handoffContext)}`;
}

/**
 * True only when the text contains an actual injected workspace-context opening
 * tag at line start, so prose mentioning `<preinjected_workspace_context>` in a
 * role brief or task body never triggers false positives.
 */
export function hasPreinjectedWorkspaceContextTag(text: string): boolean {
  return PREINJECTED_CONTEXT_TAG_RE.test(text);
}

/** True only when an actual `<preinjected_workspace_context>` tag is present now. */
function hasActualPreinjectedWorkspaceContext(
  task: string,
  options: DelegatedTaskPromptOptions | undefined,
): boolean {
  return (
    validPreinjectedRootContext(options) !== undefined || hasPreinjectedWorkspaceContextTag(task)
  );
}

/** Reconciles delegated standing preambles with actual `<preinjected_workspace_context>` presence. */
export function reconcilePreinjectedStandingPreamble(
  text: string,
  options: { readonly hasPreinjectedContext: boolean },
): string {
  if (options.hasPreinjectedContext) {
    return text
      .replaceAll(STANDING_CHILD_PREAMBLE, PREINJECTED_STANDING_CHILD_PREAMBLE)
      .replaceAll(INSPECTOR_STANDING_PREAMBLE, INSPECTOR_PREINJECTED_STANDING_PREAMBLE);
  }
  let next = text;
  if (next.includes(PREINJECTED_ROOT_CONTEXT_GUIDANCE)) {
    next = next
      .replaceAll(`${PREINJECTED_ROOT_CONTEXT_GUIDANCE}\n\n`, "")
      .replaceAll(`\n\n${PREINJECTED_ROOT_CONTEXT_GUIDANCE}`, "")
      .replaceAll(PREINJECTED_ROOT_CONTEXT_GUIDANCE, "")
      .replace(/^\n+/, "");
  }
  return next
    .replaceAll(PREINJECTED_STANDING_CHILD_PREAMBLE, STANDING_CHILD_PREAMBLE)
    .replaceAll(INSPECTOR_PREINJECTED_STANDING_PREAMBLE, INSPECTOR_STANDING_PREAMBLE);
}

const READ_ONLY_DELEGATED_ROLES = new Set(["inspector", "planner", "review", "reviewer"]);

export function isReadOnlyDelegatedRole(
  role: string | null | undefined,
  prompt: string | null | undefined,
): boolean {
  const normalizedRole = role?.trim().toLowerCase();
  if (normalizedRole !== undefined && normalizedRole.length > 0) {
    return READ_ONLY_DELEGATED_ROLES.has(normalizedRole);
  }
  if (prompt === undefined || prompt === null || prompt.length === 0) {
    return false;
  }
  const inferred = delegatedRoleFromPrompt(prompt)?.trim().toLowerCase();
  return inferred !== undefined && READ_ONLY_DELEGATED_ROLES.has(inferred);
}

function hasDelegatedTurnItemEdits(
  turnItems:
    | ReadonlyArray<{
        readonly type: string;
        readonly status?: string | undefined;
        readonly toolName?: string | null | undefined;
      }>
    | undefined,
): boolean {
  if (turnItems === undefined || turnItems.length === 0) {
    return false;
  }
  return turnItems.some(
    (item) =>
      item.type === "file_change" ||
      (item.type === "dynamic_tool" &&
        item.status === "completed" &&
        typeof item.toolName === "string" &&
        (item.toolName === "ec_ws_replace" || item.toolName.endsWith("__ec_ws_replace"))),
  );
}

/**
 * Suppresses phantom dirty-checkout file diffs/lists for read-only delegated
 * roles (`inspector`, `planner`, `review`, `reviewer`) when the child made zero
 * edits. Non-read-only roles and read-only children with actual edit turn items
 * preserve their reported files and line counts verbatim.
 */
export function filterReadOnlyDelegatedReceiptFiles(input: {
  readonly role?: string | null | undefined;
  readonly prompt?: string | null | undefined;
  readonly files?: ReadonlyArray<string> | undefined;
  readonly additions?: number | undefined;
  readonly deletions?: number | undefined;
  readonly turnItems?:
    | ReadonlyArray<{
        readonly type: string;
        readonly status?: string | undefined;
        readonly toolName?: string | null | undefined;
      }>
    | undefined;
}): {
  readonly files: ReadonlyArray<string>;
  readonly additions: number;
  readonly deletions: number;
  readonly suppressed: boolean;
} {
  const files = input.files ?? [];
  const additions = input.additions ?? 0;
  const deletions = input.deletions ?? 0;
  if (
    !isReadOnlyDelegatedRole(input.role, input.prompt) ||
    hasDelegatedTurnItemEdits(input.turnItems)
  ) {
    return { files, additions, deletions, suppressed: false };
  }
  return {
    files: [],
    additions: 0,
    deletions: 0,
    suppressed: true,
  };
}

/**
 * Guidance + context blocks that lead a prompt whose workspace context is
 * pre-injected. Keeping the guidance directly ahead of the context block lets
 * the usage-limit fallback strip both and recover the raw task text.
 */
function preinjectedPromptHead(options: DelegatedTaskPromptOptions | undefined): string {
  const context = validPreinjectedRootContext(options);
  const sections = [
    ...(context !== undefined ? [`${PREINJECTED_ROOT_CONTEXT_GUIDANCE}\n\n${context}`] : []),
    ...(options?.handoffContext !== undefined && options.handoffContext.length > 0
      ? [formatHandoffContext(options.handoffContext)]
      : []),
  ];
  return sections.length === 0 ? "" : `${sections.join("\n\n")}\n\n`;
}

function resolveDelegatedRoleBrief(
  role: string | undefined,
  task: string,
  options: DelegatedTaskPromptOptions | undefined,
): string | undefined {
  if (options?.roles === undefined || role === undefined || role === "general") {
    return undefined;
  }
  const matched = findDelegatedRole(options.roles, role.toLowerCase());
  const prompt = matched?.prompt?.trim();
  if (!prompt) return undefined;
  return task.includes(prompt) ? undefined : prompt;
}

function roleToolMap(role: string | undefined): string | undefined {
  switch (role?.toLowerCase()) {
    case "coder":
    case "implementation":
      return CODER_TOOL_MAP;
    case "reviewer":
    case "review":
      return REVIEWER_TOOL_MAP;
    default:
      return undefined;
  }
}

export function leafInspectorTaskPrompt(
  task: string,
  options?: DelegatedTaskPromptOptions,
): string {
  const contextBlock = formatDelegatedPromptContext(options);
  const preamble = hasActualPreinjectedWorkspaceContext(task, options)
    ? INSPECTOR_PREINJECTED_STANDING_PREAMBLE
    : INSPECTOR_STANDING_PREAMBLE;
  const customBrief = resolveDelegatedRoleBrief("inspector", task, options);
  const briefSection = customBrief === undefined ? "" : `\n\n${customBrief}`;
  return `${LEAF_INSPECTOR_PROMPT_MARKER}

Act as the Inspector leaf sub-agent for this task.${briefSection}

${LEAF_INSPECTOR_TOOL_GUARDRAIL}

${preamble}

${INSPECTOR_TOOL_MAP}

${LEAF_INSPECTOR_HANDOFF}${contextBlock}

${task}`;
}

function plannerTaskPrompt(task: string, options?: DelegatedTaskPromptOptions): string {
  const brief =
    resolveDelegatedRoleBrief("planner", task, options) ??
    'Plan in the read-only workspace. Use delegate_task with role: "inspector" for bounded local workspace surveys. Record the plan in ec_checklist and append findings to ec_scratchpad.';
  const preinjected = hasActualPreinjectedWorkspaceContext(task, options);
  const body = preinjected
    ? `${PLANNER_TOOL_MAP}\n\n${preinjectedPromptHead(options)}${task}\n\n${PREINJECTED_STANDING_CHILD_PREAMBLE}`
    : `${STANDING_CHILD_PREAMBLE}\n\n${PLANNER_TOOL_MAP}${formatDelegatedPromptContext(options)}\n\n${task}`;
  return `${PLANNER_PROMPT_MARKER}

Act as the planner sub-agent for this task.

${brief}

${PLANNER_TOOL_SURFACE_GUARDRAIL}

${body}`;
}

/** The task as its child receives it, with the role the caller asked for. */
export function taskPrompt(
  input: OrchestratorMcpDelegateTaskInput,
  options?: DelegatedTaskPromptOptions,
): string {
  if (input.role === "inspector") return leafInspectorTaskPrompt(input.task, options);
  if (input.role === "planner") return plannerTaskPrompt(input.task, options);
  const preinjected = hasActualPreinjectedWorkspaceContext(input.task, options);
  if (input.role === undefined || input.role === "general") {
    return preinjected
      ? `${preinjectedPromptHead(options)}${input.task}\n\n${PREINJECTED_STANDING_CHILD_PREAMBLE}`
      : `${STANDING_CHILD_PREAMBLE}${formatDelegatedPromptContext(options)}\n\n${input.task}`;
  }
  const roleBrief = resolveDelegatedRoleBrief(input.role, input.task, options);
  const roleBriefSection = roleBrief === undefined ? "" : `${roleBrief}\n\n`;
  const toolMap = roleToolMap(input.role);
  const toolMapSection = toolMap === undefined ? "" : `\n\n${toolMap}`;
  if (!preinjected) {
    return `Act as the ${input.role} sub-agent for this task.\n\n${roleBriefSection}${STANDING_CHILD_PREAMBLE}${toolMapSection}${formatDelegatedPromptContext(options)}\n\n${input.task}`;
  }
  const head = preinjectedPromptHead(options);
  return `Act as the ${input.role} sub-agent for this task.\n\n${roleBriefSection}${toolMapSection === "" ? "" : `${toolMap}\n\n`}${head}${input.task}\n\n${PREINJECTED_STANDING_CHILD_PREAMBLE}`;
}
