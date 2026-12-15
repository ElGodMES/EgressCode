import type {
  ProviderInteractionMode,
  ProviderRequestKind,
  RuntimeMode,
} from "@egresscode/contracts";
import type { FunctionTool } from "openai/resources/responses/responses";

import type { OpenAIMcpToolDefinition } from "./mcp.ts";
import { mcpToolToOpenAIFunctionTool } from "./mcp.ts";

export const OPENAI_LOCAL_RUN_COMMAND_TOOL = "run_command" as const;

export const OPENAI_LOCAL_RUN_COMMAND_DEFINITION: FunctionTool = {
  type: "function",
  name: OPENAI_LOCAL_RUN_COMMAND_TOOL,
  description:
    "Run a direct local executable with explicit arguments inside the thread's workspace root. Requires explicit one-shot user consent on a local, non-isolated, full-access root.",
  parameters: {
    type: "object",
    properties: {
      command: {
        type: "string",
        description: "Executable name or path to invoke directly without a shell wrapper.",
      },
      args: {
        type: "array",
        items: { type: "string" },
        description: "Explicit argument list passed directly to the executable.",
      },
      cwd: {
        type: "string",
        description: "Optional subdirectory within the thread's canonical workspace root.",
      },
      timeoutMs: {
        type: "integer",
        minimum: 100,
        maximum: 120000,
        description: "Optional timeout in milliseconds (bounded server-side).",
      },
    },
    required: ["command"],
    additionalProperties: false,
  },
  strict: false,
};

export type OpenAIToolCategory =
  | "read_only"
  | "file_edit"
  | "execution"
  | "host_command"
  | "coordination_write"
  | "lesson_write"
  | "unknown_or_mutating";

export interface OpenAIToolPolicyContext {
  readonly runtimeMode: RuntimeMode;
  readonly maxRuntimeMode?: RuntimeMode | undefined;
  readonly interactionMode: ProviderInteractionMode;
  readonly subagent: boolean;
  readonly delegatedRole?: string | undefined;
  readonly ancestorRoles?: ReadonlyArray<string> | undefined;
  readonly isIndependentReviewer?: boolean | undefined;
  readonly isLinkedEnvironment?: boolean | undefined;
  readonly isIsolatedWorkspace?: boolean | undefined;
  readonly hasCommandHost: boolean;
  readonly allowedMarketplaceIds?: ReadonlyArray<string> | undefined;
  /** Session-level allowances apply only to scoped file edits in supervised mode, never unconfined commands. */
  readonly approvedSessionFileEdits?: boolean | undefined;
}

export type OpenAIToolPolicyDecision =
  | {
      readonly decision: "allow";
      readonly category: OpenAIToolCategory;
    }
  | {
      readonly decision: "require_approval";
      readonly category: OpenAIToolCategory;
      readonly requestKind: ProviderRequestKind;
      readonly oneShotOnly: boolean;
      readonly reason: string;
    }
  | {
      readonly decision: "deny";
      readonly category: OpenAIToolCategory;
      readonly reason: string;
    };

const RUNTIME_MODE_RANK: Readonly<Record<RuntimeMode, number>> = {
  "approval-required": 0,
  "auto-accept-edits": 1,
  auto: 2,
  "full-access": 3,
};

const READ_ONLY_ROLES = new Set([
  "inspector",
  "researcher",
  "auditor",
  "explorer",
  "reader",
  "analyst",
  "architecture-reviewer",
]);

const REVIEWER_ROLES = new Set(["reviewer", "review", "security-reviewer"]);

const PLANNER_ROLES = new Set(["planner"]);

const LESSON_WRITE_BLOCKED_ROLES = new Set([
  ...READ_ONLY_ROLES,
  ...REVIEWER_ROLES,
  "designer",
  "design",
]);

const READ_ONLY_EC_TOOLS = new Set([
  "ec_ws_map",
  "ec_ws_search",
  "ec_ws_symbols",
  "ec_ws_read",
  "ec_ws_recent",
  "ec_diff",
  "tool_search",
  "orchestrator_capabilities",
  "task_status",
  "ec_lesson_read",
  "ec_lesson_search",
  "ec_build_hint",
  "preview_status",
  "preview_snapshot",
  "preview_wait_for",
  "ec_thread_search",
  "ec_thread_read",
  "terminal_read",
]);

const EXECUTION_EC_TOOLS = new Set(["ec_verify", "ec_verify_diff"]);

const LESSON_WRITE_EC_TOOLS = new Set([
  "ec_lesson_add",
  "ec_lesson_revise",
  "ec_lesson_record_observation",
]);

const COORDINATION_TOOLS = new Set([
  "ec_scratchpad",
  "ec_checklist",
  "delegate_task",
  "task_cancel",
  "send_to_user",
  "ec_candidate_evidence",
]);

const REVIEWER_BLOCKED_TOOLS = new Set([
  "ec_scratchpad",
  "ec_thread_search",
  ...LESSON_WRITE_EC_TOOLS,
]);

const DIAGNOSTIC_OR_EXEC_NAME_PATTERN =
  /(?:^|_)(?:verify|diagnostic|diagnostics|exec|execute|shell|command|terminal_write|run_)(?:$|_)/i;

/**
 * Clamp runtimeMode to maxRuntimeMode and fall back unsupported "auto" conservatively to
 * "approval-required" (Supervised).
 */
export function resolveEffectiveOpenAIRuntimeMode(
  runtimeMode: RuntimeMode,
  maxRuntimeMode?: RuntimeMode,
): Exclude<RuntimeMode, "auto"> {
  const clamped =
    maxRuntimeMode !== undefined &&
    RUNTIME_MODE_RANK[runtimeMode] > RUNTIME_MODE_RANK[maxRuntimeMode]
      ? maxRuntimeMode
      : runtimeMode;
  return clamped === "auto" ? "approval-required" : clamped;
}

function collectLineageRoles(ctx: OpenAIToolPolicyContext): ReadonlySet<string> {
  const roles = new Set<string>();
  const addRole = (raw: string | undefined) => {
    const normalized = raw?.trim().toLowerCase();
    if (normalized && normalized.length > 0 && normalized !== "general") {
      roles.add(normalized);
    }
  };
  addRole(ctx.delegatedRole);
  for (const role of ctx.ancestorRoles ?? []) {
    addRole(role);
  }
  return roles;
}

function isReadOnlyLineage(ctx: OpenAIToolPolicyContext, roles: ReadonlySet<string>): boolean {
  for (const role of roles) {
    if (READ_ONLY_ROLES.has(role)) return true;
  }
  return false;
}

function isReviewerLineage(ctx: OpenAIToolPolicyContext, roles: ReadonlySet<string>): boolean {
  if (ctx.isIndependentReviewer) return true;
  for (const role of roles) {
    if (REVIEWER_ROLES.has(role)) return true;
  }
  return false;
}

function isPlannerLineage(roles: ReadonlySet<string>): boolean {
  for (const role of roles) {
    if (PLANNER_ROLES.has(role)) return true;
  }
  return false;
}

function isLessonWriteBlocked(ctx: OpenAIToolPolicyContext, roles: ReadonlySet<string>): boolean {
  if (ctx.isIndependentReviewer) return true;
  for (const role of roles) {
    if (LESSON_WRITE_BLOCKED_ROLES.has(role)) return true;
  }
  return false;
}

export function classifyOpenAITool(
  toolName: string,
  args?: Readonly<Record<string, unknown>>,
): OpenAIToolCategory {
  if (toolName === OPENAI_LOCAL_RUN_COMMAND_TOOL) {
    return "host_command";
  }
  if (toolName === "ec_ws_replace") {
    return "file_edit";
  }
  if (EXECUTION_EC_TOOLS.has(toolName)) {
    return "execution";
  }
  if (LESSON_WRITE_EC_TOOLS.has(toolName)) {
    return "lesson_write";
  }
  if (READ_ONLY_EC_TOOLS.has(toolName)) {
    return "read_only";
  }
  if (COORDINATION_TOOLS.has(toolName)) {
    if (toolName === "ec_scratchpad" || toolName === "ec_checklist") {
      const action = typeof args?.action === "string" ? args.action.trim().toLowerCase() : "";
      if (action === "read") return "read_only";
    }
    return "coordination_write";
  }
  if (DIAGNOSTIC_OR_EXEC_NAME_PATTERN.test(toolName)) {
    return "execution";
  }
  return "unknown_or_mutating";
}

/**
 * Returns true for any tool call that may mutate workspace/coordination state or execute code,
 * requiring durable pre-dispatch journaling and no automatic retry on unknown outcomes.
 */
export function isEffectfulOpenAITool(
  toolName: string,
  args?: Readonly<Record<string, unknown>>,
): boolean {
  return classifyOpenAITool(toolName, args) !== "read_only";
}

/**
 * Unconfined host execution is permitted ONLY on a local, non-isolated, non-delegated,
 * non-linked, non-plan, full-access root with a configured command host, and STILL requires
 * explicit one-shot user consent on every invocation.
 */
export function canOfferLocalCommandTool(ctx: OpenAIToolPolicyContext): boolean {
  if (!ctx.hasCommandHost) return false;
  if (ctx.interactionMode === "plan") return false;
  if (ctx.subagent) return false;
  if (ctx.isLinkedEnvironment) return false;
  if (ctx.isIsolatedWorkspace) return false;
  const roles = collectLineageRoles(ctx);
  if (isReadOnlyLineage(ctx, roles) || isReviewerLineage(ctx, roles) || isPlannerLineage(roles)) {
    return false;
  }
  const effectiveMode = resolveEffectiveOpenAIRuntimeMode(ctx.runtimeMode, ctx.maxRuntimeMode);
  return effectiveMode === "full-access";
}

function marketplaceToolPrefix(toolName: string): string | undefined {
  const match = /^mcp__([^_][^_]*?)__/.exec(toolName);
  return match?.[1];
}

export function evaluateOpenAIToolPolicy(
  toolName: string,
  ctx: OpenAIToolPolicyContext,
  args?: Readonly<Record<string, unknown>>,
): OpenAIToolPolicyDecision {
  const category = classifyOpenAITool(toolName, args);
  const effectiveMode = resolveEffectiveOpenAIRuntimeMode(ctx.runtimeMode, ctx.maxRuntimeMode);
  const roles = collectLineageRoles(ctx);
  const readOnly = isReadOnlyLineage(ctx, roles);
  const reviewer = isReviewerLineage(ctx, roles);
  const planner = isPlannerLineage(roles);

  const marketplaceId = marketplaceToolPrefix(toolName);
  if (
    marketplaceId !== undefined &&
    ctx.allowedMarketplaceIds !== undefined &&
    !ctx.allowedMarketplaceIds.includes(marketplaceId)
  ) {
    return {
      decision: "deny",
      category,
      reason: `Marketplace MCP server "${marketplaceId}" is outside this thread's allowed scope.`,
    };
  }

  if (reviewer && REVIEWER_BLOCKED_TOOLS.has(toolName)) {
    return {
      decision: "deny",
      category,
      reason: `Tool "${toolName}" is not permitted for independent reviewers.`,
    };
  }

  if (category === "read_only") {
    return { decision: "allow", category };
  }

  if (category === "host_command") {
    if (!canOfferLocalCommandTool(ctx)) {
      return {
        decision: "deny",
        category,
        reason:
          "Unconfined host command execution is denied outside local, non-isolated, non-delegated full-access sessions.",
      };
    }
    return {
      decision: "require_approval",
      category,
      requestKind: "command",
      oneShotOnly: true,
      reason: "Explicit one-shot approval is required for unconfined local command execution.",
    };
  }

  if (category === "file_edit") {
    if (ctx.interactionMode === "plan") {
      return {
        decision: "deny",
        category,
        reason: "Workspace file edits are denied in plan mode.",
      };
    }
    if (readOnly || reviewer || planner) {
      return {
        decision: "deny",
        category,
        reason: "Workspace file edits are denied for read-only, reviewer, or planner roles.",
      };
    }
    if (effectiveMode === "auto-accept-edits" || effectiveMode === "full-access") {
      return { decision: "allow", category };
    }
    if (ctx.approvedSessionFileEdits) {
      return { decision: "allow", category };
    }
    return {
      decision: "require_approval",
      category,
      requestKind: "file-change",
      oneShotOnly: false,
      reason: "Supervised mode requires approval before editing workspace files.",
    };
  }

  if (category === "execution") {
    if (ctx.interactionMode === "plan") {
      return {
        decision: "deny",
        category,
        reason: "Verification and execution tools are denied in plan mode.",
      };
    }
    if (readOnly) {
      return {
        decision: "deny",
        category,
        reason: "Verification and execution tools are denied for read-only roles.",
      };
    }
    if (effectiveMode === "full-access") {
      return { decision: "allow", category };
    }
    return {
      decision: "require_approval",
      category,
      requestKind: "command",
      oneShotOnly: true,
      reason: "Explicit approval is required before running verification or diagnostic execution.",
    };
  }

  if (category === "lesson_write") {
    if (ctx.interactionMode === "plan" || isLessonWriteBlocked(ctx, roles)) {
      return {
        decision: "deny",
        category,
        reason: "Writing SIM memory lessons is denied for this mode or role.",
      };
    }
    return { decision: "allow", category };
  }

  if (category === "coordination_write") {
    if (readOnly && toolName !== "ec_scratchpad" && toolName !== "ec_checklist") {
      return {
        decision: "deny",
        category,
        reason: `Tool "${toolName}" is denied for read-only roles.`,
      };
    }
    if (reviewer && toolName !== "ec_checklist" && toolName !== "ec_candidate_evidence") {
      return {
        decision: "deny",
        category,
        reason: `Tool "${toolName}" is denied for reviewer roles.`,
      };
    }
    return { decision: "allow", category };
  }

  // Unknown or third-party tools fail closed regardless of schema hints/annotations.
  if (ctx.interactionMode === "plan" || readOnly || reviewer) {
    return {
      decision: "deny",
      category,
      reason: `Tool "${toolName}" requires write/execution authority not granted in this mode or role.`,
    };
  }
  if (effectiveMode === "full-access" && !ctx.subagent && !ctx.isLinkedEnvironment) {
    return {
      decision: "require_approval",
      category,
      requestKind: "permission",
      oneShotOnly: true,
      reason: `Explicit approval is required before invoking unverified tool "${toolName}".`,
    };
  }
  return {
    decision: "require_approval",
    category,
    requestKind: "permission",
    oneShotOnly: true,
    reason: `Supervised approval is required before invoking tool "${toolName}".`,
  };
}

/**
 * Build the list of OpenAI FunctionTool declarations exposed for the current model step by
 * intersecting the live EC MCP catalog with the strict policy, plus run_command when permitted.
 */
export function buildAuthorizedOpenAIFunctionTools(input: {
  readonly mcpCatalog: ReadonlyArray<OpenAIMcpToolDefinition>;
  readonly policy: OpenAIToolPolicyContext;
}): ReadonlyArray<FunctionTool> {
  const tools: Array<FunctionTool> = [];
  const seen = new Set<string>();

  for (const mcpTool of input.mcpCatalog) {
    if (mcpTool.name === OPENAI_LOCAL_RUN_COMMAND_TOOL) continue;
    if (seen.has(mcpTool.name)) continue;
    const verdict = evaluateOpenAIToolPolicy(mcpTool.name, input.policy);
    if (verdict.decision === "deny") continue;
    seen.add(mcpTool.name);
    tools.push(mcpToolToOpenAIFunctionTool(mcpTool));
  }

  if (canOfferLocalCommandTool(input.policy)) {
    tools.push(OPENAI_LOCAL_RUN_COMMAND_DEFINITION);
  }

  return tools;
}

/**
 * Authorize a concrete tool call before execution (and again after approval).
 * Hiding alone is insufficient: every call must exist in the current authorized catalog
 * AND satisfy the current policy for its exact arguments.
 */
export function authorizeOpenAIToolExecution(input: {
  readonly toolName: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly mcpCatalog: ReadonlyArray<OpenAIMcpToolDefinition>;
  readonly policy: OpenAIToolPolicyContext;
}): OpenAIToolPolicyDecision {
  if (input.toolName === OPENAI_LOCAL_RUN_COMMAND_TOOL) {
    return evaluateOpenAIToolPolicy(input.toolName, input.policy, input.args);
  }
  if (!input.mcpCatalog.some((tool) => tool.name === input.toolName)) {
    return {
      decision: "deny",
      category: classifyOpenAITool(input.toolName, input.args),
      reason: `Tool "${input.toolName}" is not in the current authorized EC MCP catalog.`,
    };
  }
  return evaluateOpenAIToolPolicy(input.toolName, input.policy, input.args);
}
