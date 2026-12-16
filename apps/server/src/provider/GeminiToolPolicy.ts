import type {
  ProviderInteractionMode,
  ProviderRequestKind,
  RuntimeMode,
} from "@egresscode/contracts";
import type { OpenAIMcpToolDefinition } from "@egresscode/provider-openai/server";

import type { GeminiFunctionDeclaration, GeminiToolDeclaration } from "./GeminiVertexClient.ts";

export const GEMINI_LOCAL_RUN_COMMAND_TOOL = "run_command" as const;

const GEMINI_LOCAL_RUN_COMMAND_DECLARATION: GeminiFunctionDeclaration = {
  name: GEMINI_LOCAL_RUN_COMMAND_TOOL,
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
        description: "Optional timeout in milliseconds (bounded server-side).",
      },
    },
    required: ["command"],
  },
};

export type GeminiToolCategory =
  | "read_only"
  | "file_edit"
  | "execution"
  | "host_command"
  | "coordination_write"
  | "lesson_write"
  | "unknown_or_mutating";

export interface GeminiToolPolicyContext {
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
  readonly approvedSessionFileEdits?: boolean | undefined;
}

export type GeminiToolPolicyDecision =
  | {
      readonly decision: "allow";
      readonly category: GeminiToolCategory;
    }
  | {
      readonly decision: "require_approval";
      readonly category: GeminiToolCategory;
      readonly requestKind: ProviderRequestKind;
      readonly oneShotOnly: boolean;
      readonly reason: string;
    }
  | {
      readonly decision: "deny";
      readonly category: GeminiToolCategory;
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

function resolveEffectiveGeminiRuntimeMode(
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

function collectLineageRoles(ctx: GeminiToolPolicyContext): ReadonlySet<string> {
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

function isReadOnlyLineage(roles: ReadonlySet<string>): boolean {
  for (const role of roles) {
    if (READ_ONLY_ROLES.has(role)) return true;
  }
  return false;
}

function isReviewerLineage(ctx: GeminiToolPolicyContext, roles: ReadonlySet<string>): boolean {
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

function isLessonWriteBlocked(ctx: GeminiToolPolicyContext, roles: ReadonlySet<string>): boolean {
  if (ctx.isIndependentReviewer) return true;
  for (const role of roles) {
    if (LESSON_WRITE_BLOCKED_ROLES.has(role)) return true;
  }
  return false;
}

function classifyGeminiTool(
  toolName: string,
  args?: Readonly<Record<string, unknown>>,
): GeminiToolCategory {
  if (toolName === GEMINI_LOCAL_RUN_COMMAND_TOOL) return "host_command";
  if (toolName === "ec_ws_replace") return "file_edit";
  if (EXECUTION_EC_TOOLS.has(toolName)) return "execution";
  if (LESSON_WRITE_EC_TOOLS.has(toolName)) return "lesson_write";
  if (READ_ONLY_EC_TOOLS.has(toolName)) return "read_only";
  if (COORDINATION_TOOLS.has(toolName)) {
    if (toolName === "ec_scratchpad" || toolName === "ec_checklist") {
      const action = typeof args?.action === "string" ? args.action.trim().toLowerCase() : "";
      if (action === "read") return "read_only";
    }
    return "coordination_write";
  }
  if (DIAGNOSTIC_OR_EXEC_NAME_PATTERN.test(toolName)) return "execution";
  return "unknown_or_mutating";
}

function canOfferGeminiLocalCommandTool(ctx: GeminiToolPolicyContext): boolean {
  if (!ctx.hasCommandHost) return false;
  if (ctx.interactionMode === "plan") return false;
  if (ctx.subagent) return false;
  if (ctx.isLinkedEnvironment) return false;
  if (ctx.isIsolatedWorkspace) return false;
  const roles = collectLineageRoles(ctx);
  if (isReadOnlyLineage(roles) || isReviewerLineage(ctx, roles) || isPlannerLineage(roles)) {
    return false;
  }
  return resolveEffectiveGeminiRuntimeMode(ctx.runtimeMode, ctx.maxRuntimeMode) === "full-access";
}

function marketplaceToolPrefix(toolName: string): string | undefined {
  const match = /^mcp__([^_][^_]*?)__/.exec(toolName);
  return match?.[1];
}

function evaluateGeminiToolPolicy(
  toolName: string,
  ctx: GeminiToolPolicyContext,
  args?: Readonly<Record<string, unknown>>,
): GeminiToolPolicyDecision {
  const category = classifyGeminiTool(toolName, args);
  const effectiveMode = resolveEffectiveGeminiRuntimeMode(ctx.runtimeMode, ctx.maxRuntimeMode);
  const roles = collectLineageRoles(ctx);

  const marketplaceId = marketplaceToolPrefix(toolName);
  if (marketplaceId !== undefined) {
    const allowed = ctx.allowedMarketplaceIds;
    if (!allowed || !allowed.includes(marketplaceId)) {
      return {
        decision: "deny",
        category,
        reason: `Marketplace tool "${toolName}" is not authorized for this thread.`,
      };
    }
  }

  if (isReviewerLineage(ctx, roles) && REVIEWER_BLOCKED_TOOLS.has(toolName)) {
    return {
      decision: "deny",
      category,
      reason: `Tool "${toolName}" is not permitted for reviewer threads.`,
    };
  }

  if (category === "lesson_write" && isLessonWriteBlocked(ctx, roles)) {
    return {
      decision: "deny",
      category,
      reason: `Tool "${toolName}" is not permitted for read-only or reviewer roles.`,
    };
  }

  if (category === "read_only") {
    return { decision: "allow", category };
  }

  if (ctx.interactionMode === "plan") {
    if (category === "coordination_write") {
      return { decision: "allow", category };
    }
    return {
      decision: "deny",
      category,
      reason: `Tool "${toolName}" is blocked in plan mode.`,
    };
  }

  if (isReadOnlyLineage(roles) || isReviewerLineage(ctx, roles) || isPlannerLineage(roles)) {
    if (category === "coordination_write" && !isReviewerLineage(ctx, roles)) {
      return { decision: "allow", category };
    }
    return {
      decision: "deny",
      category,
      reason: `Tool "${toolName}" is blocked for read-only, reviewer, or planner roles.`,
    };
  }

  if (category === "host_command") {
    if (!canOfferGeminiLocalCommandTool(ctx)) {
      return {
        decision: "deny",
        category,
        reason:
          "Local command execution requires a local, non-isolated, non-delegated, full-access root session.",
      };
    }
    return {
      decision: "require_approval",
      category,
      requestKind: "command",
      oneShotOnly: true,
      reason: "Explicit one-shot user approval is required before running a local command.",
    };
  }

  if (category === "file_edit") {
    if (effectiveMode === "full-access" || effectiveMode === "auto-accept-edits") {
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
      reason: "File edits require user approval in supervised mode.",
    };
  }

  if (category === "execution") {
    if (effectiveMode === "full-access") {
      return { decision: "allow", category };
    }
    return {
      decision: "require_approval",
      category,
      requestKind: "command",
      oneShotOnly: true,
      reason: `Verification or execution tool "${toolName}" requires user approval.`,
    };
  }

  if (category === "coordination_write" || category === "lesson_write") {
    return { decision: "allow", category };
  }

  if (effectiveMode === "full-access") {
    return { decision: "allow", category };
  }
  return {
    decision: "require_approval",
    category,
    requestKind: "permission",
    oneShotOnly: true,
    reason: `Tool "${toolName}" requires explicit user approval.`,
  };
}

export function authorizeGeminiToolExecution(input: {
  readonly toolName: string;
  readonly args?: Readonly<Record<string, unknown>> | undefined;
  readonly mcpCatalog: ReadonlyArray<OpenAIMcpToolDefinition>;
  readonly policy: GeminiToolPolicyContext;
}): GeminiToolPolicyDecision {
  if (input.toolName !== GEMINI_LOCAL_RUN_COMMAND_TOOL) {
    const listed = input.mcpCatalog.some((tool) => tool.name === input.toolName);
    if (!listed) {
      return {
        decision: "deny",
        category: "unknown_or_mutating",
        reason: `Tool "${input.toolName}" is not listed in the authorized EC MCP session.`,
      };
    }
  }
  return evaluateGeminiToolPolicy(input.toolName, input.policy, input.args);
}

/**
 * Sanitize an MCP JSON Schema node into a Vertex AI compatible OpenAPI-subset schema.
 * Drops unsupported JSON Schema keywords such as $schema, additionalProperties, and $defs.
 */
function sanitizeVertexSchemaNode(raw: unknown, depth = 0): Record<string, unknown> {
  if (depth > 8 || typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { type: "string" };
  }
  const node = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};

  let resolvedType = typeof node.type === "string" ? node.type : undefined;
  if (!resolvedType && Array.isArray(node.type)) {
    const firstNonNull = node.type.find((entry) => typeof entry === "string" && entry !== "null");
    if (typeof firstNonNull === "string") {
      resolvedType = firstNonNull;
    }
  }
  if (!resolvedType) {
    if (typeof node.properties === "object" && node.properties !== null) {
      resolvedType = "object";
    } else if (node.items !== undefined) {
      resolvedType = "array";
    } else {
      resolvedType = "string";
    }
  }
  out.type = resolvedType;

  if (typeof node.description === "string" && node.description.trim().length > 0) {
    out.description = node.description;
  }

  if (Array.isArray(node.enum)) {
    const stringEnum = node.enum.filter((entry): entry is string => typeof entry === "string");
    if (stringEnum.length > 0 && resolvedType === "string") {
      out.enum = stringEnum;
    }
  }

  if (resolvedType === "object") {
    const sanitizedProps: Record<string, unknown> = {};
    if (
      typeof node.properties === "object" &&
      node.properties !== null &&
      !Array.isArray(node.properties)
    ) {
      for (const [key, value] of Object.entries(node.properties as Record<string, unknown>)) {
        sanitizedProps[key] = sanitizeVertexSchemaNode(value, depth + 1);
      }
    }
    out.properties = sanitizedProps;
    if (Array.isArray(node.required)) {
      const required = node.required.filter(
        (key): key is string => typeof key === "string" && Object.hasOwn(sanitizedProps, key),
      );
      if (required.length > 0) {
        out.required = required;
      }
    }
  } else if (resolvedType === "array") {
    out.items = sanitizeVertexSchemaNode(node.items, depth + 1);
  }

  return out;
}

function mcpToolToGeminiFunctionDeclaration(
  tool: OpenAIMcpToolDefinition,
): GeminiFunctionDeclaration {
  const rawSchema = tool.inputSchema ?? { type: "object", properties: {} };
  const sanitized = sanitizeVertexSchemaNode({ ...rawSchema, type: "object" });
  return {
    name: tool.name,
    ...(tool.description ? { description: tool.description } : {}),
    parameters: sanitized,
  };
}

export function buildAuthorizedGeminiTools(input: {
  readonly mcpCatalog: ReadonlyArray<OpenAIMcpToolDefinition>;
  readonly policy: GeminiToolPolicyContext;
}): ReadonlyArray<GeminiToolDeclaration> {
  const declarations: Array<GeminiFunctionDeclaration> = [];
  for (const tool of input.mcpCatalog) {
    const decision = evaluateGeminiToolPolicy(tool.name, input.policy);
    if (decision.decision !== "deny") {
      declarations.push(mcpToolToGeminiFunctionDeclaration(tool));
    }
  }
  if (canOfferGeminiLocalCommandTool(input.policy)) {
    declarations.push(GEMINI_LOCAL_RUN_COMMAND_DECLARATION);
  }
  if (declarations.length === 0) {
    return [];
  }
  return [{ functionDeclarations: declarations }];
}
