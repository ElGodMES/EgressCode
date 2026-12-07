// @effect-diagnostics nodeBuiltinImport:off
import {
  CandidateEvidenceInput,
  CandidateSelector,
  type ProviderInteractionMode,
  type RuntimeMode,
} from "@egresscode/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { isEcMcpServerName, isMcpToolIdentifier } from "@egresscode/shared/ecMcpToolPresentation";

import {
  extractMcpToolCallIdentity,
  parsePermissionRequest,
  type AcpMcpToolCallIdentity,
} from "./runtimeModel.ts";

export interface AcpRuntimePolicy {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode?: ProviderInteractionMode;
  readonly delegatedRole?: string;
  readonly cwd: string | null;
  readonly approvalPolicy?: unknown;
  readonly sandboxPolicy?: unknown;
}

export type AcpPermissionDisposition = "allow" | "ask" | "deny";

export function unknownRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function resolveAcpPermissionPath(path: string, cwd: string | null): string | undefined {
  const trimmed = path.trim();
  if (trimmed.length === 0) return undefined;
  if (NodePath.isAbsolute(trimmed)) return trimmed;
  if (cwd === null || cwd.trim().length === 0) return undefined;
  return `${cwd}${cwd.endsWith(NodePath.sep) ? "" : NodePath.sep}${trimmed}`;
}

function acpPathIsWithinRoot(path: string, root: string): boolean {
  const relative = NodePath.relative(root, path);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${NodePath.sep}`) &&
      !NodePath.isAbsolute(relative))
  );
}

// Canonicalize existing ancestors for symlink-aware checks of new paths; fail closed on errors.
function acpCanonicalPathForContainment(path: string): string | undefined {
  // realpath must resolve symlinks before ..; lexical normalization can hide traversal.
  let candidate = path;
  const missingSuffix: Array<string> = [];

  while (true) {
    try {
      return NodePath.resolve(NodeFS.realpathSync.native(candidate), ...missingSuffix);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
        return undefined;
      }
    }

    try {
      NodeFS.lstatSync(candidate);
      return undefined;
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
        return undefined;
      }
    }

    const parent = NodePath.dirname(candidate);
    if (parent === candidate) return undefined;
    missingSuffix.unshift(NodePath.basename(candidate));
    candidate = parent;
  }
}

interface AcpPolicyOperation {
  readonly kind: string | null | undefined;
  readonly locations: ReadonlyArray<{ readonly path: string }> | null | undefined;
}

function acpPolicyRequiresApproval(runtimePolicy: AcpRuntimePolicy): boolean {
  return runtimePolicy.approvalPolicy === undefined
    ? runtimePolicy.runtimeMode === "approval-required"
    : runtimePolicy.approvalPolicy !== "never";
}

function isAcpReadKind(toolKind: string): boolean {
  return toolKind === "read" || toolKind === "search" || toolKind === "think";
}

/** Reads never ask; an absent sandbox implies read-only in approval-required mode. */
function acpReadDisposition(runtimePolicy: AcpRuntimePolicy): "allow" | "deny" {
  switch (unknownRecord(runtimePolicy.sandboxPolicy)?.type) {
    case undefined:
    case "readOnly":
    case "workspaceWrite":
    case "dangerFullAccess":
    case "externalSandbox":
      return "allow";
    default:
      return "deny";
  }
}

function acpWorkspaceWriteAllowsMutation(
  runtimePolicy: AcpRuntimePolicy,
  sandboxPolicy: Record<string, unknown>,
  locations: AcpPolicyOperation["locations"],
): boolean {
  const cwd =
    typeof runtimePolicy.cwd === "string" && runtimePolicy.cwd.trim().length > 0
      ? (resolveAcpPermissionPath(runtimePolicy.cwd, process.cwd()) ?? null)
      : null;
  const roots: Array<string> = [];
  if (cwd !== null) {
    const canonicalCwd = acpCanonicalPathForContainment(cwd);
    if (canonicalCwd !== undefined) roots.push(canonicalCwd);
  }
  const writableRoots = sandboxPolicy.writableRoots;
  if (Array.isArray(writableRoots)) {
    for (const writableRoot of writableRoots) {
      if (typeof writableRoot !== "string") continue;
      const resolved = resolveAcpPermissionPath(writableRoot, cwd);
      if (resolved === undefined) continue;
      const canonicalRoot = acpCanonicalPathForContainment(resolved);
      if (canonicalRoot !== undefined) roots.push(canonicalRoot);
    }
  }
  if (roots.length === 0) return false;

  if (locations === undefined || locations === null || locations.length === 0) {
    return false;
  }
  for (const location of locations) {
    const resolved = resolveAcpPermissionPath(location.path, cwd);
    const canonicalPath =
      resolved === undefined ? undefined : acpCanonicalPathForContainment(resolved);
    if (
      canonicalPath === undefined ||
      !roots.some((root) => acpPathIsWithinRoot(canonicalPath, root))
    ) {
      return false;
    }
  }
  return true;
}

function normalizeDelegatedRole(role: string | undefined): string | undefined {
  const normalized = role?.trim().toLowerCase().replace(/_/g, "-");
  return normalized !== undefined && normalized.length > 0 ? normalized : undefined;
}

function isReviewerDelegatedRole(role: string | undefined): boolean {
  switch (normalizeDelegatedRole(role)) {
    case "reviewer":
    case "review":
    case "security-reviewer":
      return true;
    default:
      return false;
  }
}

function isReadOnlyDelegatedRole(role: string | undefined): boolean {
  switch (normalizeDelegatedRole(role)) {
    case "planner":
    case "inspector":
    case "inspector leaf":
    case "reviewer":
    case "review":
    case "design":
    case "designer":
    case "architect":
    case "researcher":
    case "research":
    case "security-reviewer":
      return true;
    default:
      return false;
  }
}

const READ_ONLY_ECCODE_MCP_TOOLS: ReadonlySet<string> = new Set([
  "ec_ws_map",
  "ec_ws_read",
  "ec_ws_search",
  "ec_ws_symbols",
  "ec_ws_recent",
  "ec_diff",
  "ec_verify",
  "ec_verify_diff",
  "ec_lesson_read",
  "ec_lesson_search",
]);

const ACP_SHELL_COMMAND_PAYLOAD_KEYS: ReadonlySet<string> = new Set([
  "command",
  "cmd",
  "commandline",
  "command_line",
  "cmdline",
  "argv",
  "args",
  "script",
  "executable",
  "shell",
  "bash",
  "powershell",
  "pwsh",
]);

const EC_VERIFY_PARAMETER_KEYS: ReadonlySet<string> = new Set([
  "mode",
  "cwd",
  "files",
  "testName",
  "cursor",
  "toolSummary",
]);

const EC_VERIFY_DIFF_PARAMETER_KEYS: ReadonlySet<string> = new Set([
  "cwd",
  "baseRef",
  "paths",
  "scopedOnly",
  "verifyCmd",
  "checklistItemId",
  "candidate",
  "toolSummary",
]);

const EC_CANDIDATE_EVIDENCE_PARAMETER_KEYS: ReadonlySet<string> = new Set([
  "checklistItemId",
  "receiptId",
  "artifactDigest",
  "offset",
  "toolSummary",
]);

// Planners coordinate items and append notes; clear, extend_cap, and scratchpad rewrites stay with the lead.
const PLANNER_CHECKLIST_ACTIONS: ReadonlySet<string> = new Set([
  "read",
  "add_item",
  "update_item",
  "remove_item",
  "reassign_item",
  "set",
  "add",
  "update",
]);

const PLANNER_SCRATCHPAD_ACTIONS: ReadonlySet<string> = new Set(["read", "append"]);

const decodeCandidateSelector = Schema.decodeUnknownOption(CandidateSelector);
const decodeCandidateEvidenceInput = Schema.decodeUnknownOption(CandidateEvidenceInput);

const ACP_MCP_WRAPPER_KEYS: ReadonlySet<string> = new Set(["ServerName", "ToolName", "Arguments"]);

function recordHasAcpShellCommandKey(record: Record<string, unknown> | undefined): boolean {
  if (record === undefined) return false;
  for (const [key, value] of Object.entries(record)) {
    if (value !== undefined && ACP_SHELL_COMMAND_PAYLOAD_KEYS.has(key.trim().toLowerCase())) {
      return true;
    }
  }
  return false;
}

function hasAcpShellCommandPayload(
  toolCall: { readonly command?: string | undefined },
  rawInput: unknown,
): boolean {
  if (toolCall.command !== undefined) return true;
  if (typeof rawInput === "string") return true;
  const record = unknownRecord(rawInput);
  if (record === undefined) return false;
  return (
    recordHasAcpShellCommandKey(record) ||
    recordHasAcpShellCommandKey(unknownRecord(record.arguments)) ||
    recordHasAcpShellCommandKey(unknownRecord(record.Arguments)) ||
    recordHasAcpShellCommandKey(unknownRecord(record.input))
  );
}

function executeKindEccodeParameterKeys(
  tool: string,
  delegatedRole: string | undefined,
): ReadonlySet<string> | undefined {
  switch (tool) {
    case "ec_verify":
      return EC_VERIFY_PARAMETER_KEYS;
    case "ec_verify_diff":
      return EC_VERIFY_DIFF_PARAMETER_KEYS;
    case "ec_candidate_evidence":
      return isReviewerDelegatedRole(delegatedRole)
        ? EC_CANDIDATE_EVIDENCE_PARAMETER_KEYS
        : undefined;
    default:
      return undefined;
  }
}

/** Candidate selectors and evidence reads must decode with the MCP server's contract schemas. */
function hasValidExecuteKindEccodeParameterValues(
  tool: string,
  input: Record<string, unknown>,
): boolean {
  switch (tool) {
    case "ec_verify_diff":
      return (
        input.candidate === undefined || Option.isSome(decodeCandidateSelector(input.candidate))
      );
    case "ec_candidate_evidence":
      return Option.isSome(decodeCandidateEvidenceInput(input));
    default:
      return true;
  }
}

function executeKindEccodeParameters(
  rawRecord: Record<string, unknown>,
  mcpInput: Record<string, unknown> | undefined,
  allowedKeys: ReadonlySet<string>,
): Record<string, unknown> | undefined {
  const rawKeys = Object.keys(rawRecord);
  if (rawKeys.length === 0) return undefined;
  if (rawKeys.every((key) => allowedKeys.has(key))) return rawRecord;
  if (
    mcpInput !== undefined &&
    mcpInput !== rawRecord &&
    rawKeys.every((key) => ACP_MCP_WRAPPER_KEYS.has(key))
  ) {
    const inputKeys = Object.keys(mcpInput);
    return inputKeys.length > 0 && inputKeys.every((key) => allowedKeys.has(key))
      ? mcpInput
      : undefined;
  }
  return undefined;
}

function isAllowedExecuteKindEccodeParameterCall(
  tool: string,
  rawInput: unknown,
  mcpInput: Record<string, unknown> | undefined,
  delegatedRole: string | undefined,
): boolean {
  const allowedKeys = executeKindEccodeParameterKeys(tool, delegatedRole);
  const rawRecord = unknownRecord(rawInput);
  if (allowedKeys === undefined || rawRecord === undefined) return false;
  const input = executeKindEccodeParameters(rawRecord, mcpInput, allowedKeys);
  return input !== undefined && hasValidExecuteKindEccodeParameterValues(tool, input);
}

const ACP_MCP_IDENTITY_META_KEYS: ReadonlyArray<string> = [
  "toolName",
  "serverId",
  "is_mcp_tool_call",
  "kiro",
  "claudeCode",
  "goose",
  "cognition.ai/inferenceToolName",
];

function hasAcpMcpIdentityMetadata(
  request: EffectAcpSchema.RequestPermissionRequest,
  toolCall: { readonly data: Record<string, unknown> } | undefined,
): boolean {
  if (toolCall?.data.name != null) return true;
  return [unknownRecord(request.toolCall._meta), unknownRecord(toolCall?.data.meta)].some(
    (meta) => meta !== undefined && ACP_MCP_IDENTITY_META_KEYS.some((key) => meta[key] != null),
  );
}

/**
 * Antigravity's `call_mcp_tool` reports eccode calls as `kind: "execute"`. Return the wrapper's
 * Arguments only when its title, wrapper server, and tool agree, with no other identity metadata.
 */
function consistentAntigravityEccodeWrapper(
  tool: string,
  request: EffectAcpSchema.RequestPermissionRequest,
  toolCall: { readonly data: Record<string, unknown> } | undefined,
): { readonly args: Record<string, unknown> | undefined } | undefined {
  const rawRecord = unknownRecord(request.toolCall.rawInput);
  if (rawRecord === undefined) return undefined;
  if (!Object.keys(rawRecord).every((key) => ACP_MCP_WRAPPER_KEYS.has(key))) return undefined;
  if (
    typeof rawRecord.ServerName !== "string" ||
    !isEcMcpServerName(rawRecord.ServerName.trim()) ||
    typeof rawRecord.ToolName !== "string"
  ) {
    return undefined;
  }
  const toolName = rawRecord.ToolName.trim();
  if (
    toolName.toLowerCase() !== tool ||
    request.toolCall.title?.trim() !== `MCP Tool ${toolName}` ||
    hasAcpMcpIdentityMetadata(request, toolCall)
  ) {
    return undefined;
  }
  const args = rawRecord.Arguments;
  if (args !== undefined && unknownRecord(args) === undefined) return undefined;
  return { args: unknownRecord(args) };
}

/** Parameter-checked tools stay in `isAllowedExecuteKindEccodeParameterCall`. */
function isAntigravityEccodeMcpWrapperReadCall(
  tool: string,
  request: EffectAcpSchema.RequestPermissionRequest,
  toolCall: { readonly data: Record<string, unknown> } | undefined,
): boolean {
  if (tool === "ec_verify" || tool === "ec_verify_diff") return false;
  const wrapper = consistentAntigravityEccodeWrapper(tool, request, toolCall);
  return wrapper !== undefined && isReadOnlyEccodeMcpToolCall(tool, wrapper.args);
}

function isAntigravityEccodeMcpWrapperPlannerCoordinationCall(
  tool: string,
  request: EffectAcpSchema.RequestPermissionRequest,
  toolCall: { readonly data: Record<string, unknown> } | undefined,
  delegatedRole: string | undefined,
): boolean {
  if (normalizeDelegatedRole(delegatedRole) !== "planner") return false;
  const actions =
    tool === "ec_checklist"
      ? PLANNER_CHECKLIST_ACTIONS
      : tool === "ec_scratchpad"
        ? PLANNER_SCRATCHPAD_ACTIONS
        : undefined;
  if (actions === undefined) return false;
  const action = consistentAntigravityEccodeWrapper(tool, request, toolCall)?.args?.action;
  return typeof action === "string" && actions.has(action);
}

/** Antigravity's `call_mcp_tool` prompts are titled "MCP Tool <tool>", which the shared unwrapper skips. */
function antigravityMcpToolPromptIdentity(
  request: EffectAcpSchema.RequestPermissionRequest,
  toolCall: { readonly data: Record<string, unknown> } | undefined,
): AcpMcpToolCallIdentity | undefined {
  const rawRecord = unknownRecord(request.toolCall.rawInput);
  const serverName = typeof rawRecord?.ServerName === "string" ? rawRecord.ServerName.trim() : "";
  const toolName = typeof rawRecord?.ToolName === "string" ? rawRecord.ToolName.trim() : "";
  if (
    serverName.length === 0 ||
    !isMcpToolIdentifier(toolName) ||
    request.toolCall.title?.trim() !== `MCP Tool ${toolName}` ||
    hasAcpMcpIdentityMetadata(request, toolCall)
  ) {
    return undefined;
  }
  const input = unknownRecord(rawRecord?.Arguments);
  return {
    server: isEcMcpServerName(serverName) ? "eccode" : serverName,
    tool: toolName,
    ...(input === undefined ? {} : { input }),
  };
}

function extractAcpMcpToolInput(
  request: EffectAcpSchema.RequestPermissionRequest,
  mcp: { readonly input?: Record<string, unknown> },
): Record<string, unknown> | undefined {
  const rawInput = unknownRecord(request.toolCall.rawInput);
  return (
    mcp.input ??
    unknownRecord(rawInput?.arguments) ??
    unknownRecord(rawInput?.Arguments) ??
    unknownRecord(rawInput?.input) ??
    rawInput
  );
}

function extractAcpMcpAction(toolInput: Record<string, unknown> | undefined): string | undefined {
  return typeof toolInput?.action === "string" ? toolInput.action.trim().toLowerCase() : undefined;
}

function isReadOnlyEccodeMcpToolCall(
  tool: string,
  toolInput: Record<string, unknown> | undefined,
): boolean {
  if (READ_ONLY_ECCODE_MCP_TOOLS.has(tool)) return true;
  if (tool === "ec_checklist" || tool === "ec_scratchpad") {
    return extractAcpMcpAction(toolInput) === "read";
  }
  return false;
}

function isDisallowedWriteEccodeToolForDelegatedRole(
  delegatedRole: string | undefined,
  tool: string,
  toolInput: Record<string, unknown> | undefined,
): boolean {
  if (tool === "ec_ws_replace") return true;
  if (normalizeDelegatedRole(delegatedRole) === "planner") return false;
  return (
    (tool === "ec_checklist" || tool === "ec_scratchpad") &&
    extractAcpMcpAction(toolInput) !== "read"
  );
}

function isUnconditionallyReadOnlyAcpPolicy(runtimePolicy: AcpRuntimePolicy): boolean {
  return (
    runtimePolicy.interactionMode === "plan" || isReadOnlyDelegatedRole(runtimePolicy.delegatedRole)
  );
}

function acpOperationDisposition(
  runtimePolicy: AcpRuntimePolicy,
  operation: AcpPolicyOperation,
): AcpPermissionDisposition {
  const toolKind = operation.kind ?? "other";
  if (isAcpReadKind(toolKind)) {
    return acpReadDisposition(runtimePolicy);
  }
  if (isUnconditionallyReadOnlyAcpPolicy(runtimePolicy)) {
    return "deny";
  }
  if (acpPolicyRequiresApproval(runtimePolicy)) {
    return "ask";
  }

  const sandboxPolicy = unknownRecord(runtimePolicy.sandboxPolicy);
  switch (sandboxPolicy?.type) {
    case "readOnly":
      return "deny";
    case "workspaceWrite":
      if (isAcpMutationKind(toolKind)) {
        return acpWorkspaceWriteAllowsMutation(
          runtimePolicy,
          sandboxPolicy ?? {},
          operation.locations,
        )
          ? "allow"
          : "deny";
      }
      return "deny";
    case "dangerFullAccess":
    case "externalSandbox":
      return "allow";
    case undefined:
      if (runtimePolicy.runtimeMode === "approval-required") return "deny";
      if (
        runtimePolicy.runtimeMode === "auto-accept-edits" &&
        runtimePolicy.approvalPolicy === undefined &&
        !isAcpMutationKind(toolKind)
      ) {
        return "ask";
      }
      return "allow";
    default:
      return "deny";
  }
}

function isAcpMutationKind(toolKind: string): boolean {
  return toolKind === "edit" || toolKind === "delete" || toolKind === "move";
}

export function acpPermissionDisposition(
  runtimePolicy: AcpRuntimePolicy,
  request: EffectAcpSchema.RequestPermissionRequest,
): AcpPermissionDisposition {
  const toolKind = request.toolCall.kind ?? "other";
  if (toolKind === "other" || toolKind === "execute") {
    const parsed = parsePermissionRequest(request);
    const mcp =
      (parsed.toolCall === undefined ? undefined : extractMcpToolCallIdentity(parsed.toolCall)) ??
      (toolKind === "execute"
        ? antigravityMcpToolPromptIdentity(request, parsed.toolCall)
        : undefined);
    const mcpTool = mcp?.tool.trim().toLowerCase();
    if (
      mcp?.server === "eccode" &&
      mcpTool !== undefined &&
      mcp.viaShellFallback !== true &&
      parsed.toolCall !== undefined &&
      !hasAcpShellCommandPayload(parsed.toolCall, request.toolCall.rawInput) &&
      (toolKind === "other" ||
        isAllowedExecuteKindEccodeParameterCall(
          mcpTool,
          request.toolCall.rawInput,
          mcp.input,
          runtimePolicy.delegatedRole,
        ) ||
        isAntigravityEccodeMcpWrapperReadCall(mcpTool, request, parsed.toolCall) ||
        isAntigravityEccodeMcpWrapperPlannerCoordinationCall(
          mcpTool,
          request,
          parsed.toolCall,
          runtimePolicy.delegatedRole,
        ))
    ) {
      const mcpInput = extractAcpMcpToolInput(request, mcp);
      // EC's authenticated MCP server enforces per-role and per-mode boundaries.
      if (isReadOnlyDelegatedRole(runtimePolicy.delegatedRole)) {
        if (
          !isDisallowedWriteEccodeToolForDelegatedRole(
            runtimePolicy.delegatedRole,
            mcpTool,
            mcpInput,
          )
        ) {
          return acpReadDisposition(runtimePolicy);
        }
      } else if (
        isReadOnlyEccodeMcpToolCall(mcpTool, mcpInput) &&
        (!acpPolicyRequiresApproval(runtimePolicy) ||
          isUnconditionallyReadOnlyAcpPolicy(runtimePolicy))
      ) {
        return acpReadDisposition(runtimePolicy);
      } else if (
        toolKind === "other" &&
        runtimePolicy.interactionMode === "plan" &&
        (mcpTool === "ec_checklist" || mcpTool === "ec_scratchpad") &&
        [undefined, "orchestrator"].includes(normalizeDelegatedRole(runtimePolicy.delegatedRole))
      ) {
        // Plan mode keeps coordination state writable for the root/orchestrator; planners pass above.
        return acpReadDisposition(runtimePolicy);
      }
    }
  }
  return acpOperationDisposition(runtimePolicy, {
    kind: request.toolCall.kind,
    locations: request.toolCall.locations,
  });
}

export function acpMcpToolApprovalElicitationDisposition(
  runtimePolicy: AcpRuntimePolicy,
  request: EffectAcpSchema.CreateElicitationRequest,
  nativeRequestId?: string,
): "ask" | "allow" | undefined {
  if (
    request.mode !== "form" ||
    (unknownRecord(request._meta)?.codex_approval_kind !== "mcp_tool_call" &&
      nativeRequestId?.startsWith("mcp_tool_call_approval_") !== true)
  ) {
    return undefined;
  }
  // EC's authenticated MCP endpoint enforces scope; only explicit approval mode needs a user prompt.
  return acpPolicyRequiresApproval(runtimePolicy) ? "ask" : "allow";
}

export function acpClientExecuteDisposition(
  runtimePolicy: AcpRuntimePolicy,
): AcpPermissionDisposition {
  return acpOperationDisposition(runtimePolicy, { kind: "execute", locations: undefined });
}

export function acpClientWriteDisposition(
  runtimePolicy: AcpRuntimePolicy,
  path: string,
): AcpPermissionDisposition {
  return acpOperationDisposition(runtimePolicy, {
    kind: "edit",
    locations: [{ path }],
  });
}

export interface AcpApprovalGrantInput {
  /** The approved request's ACP tool kind, after ID-only requests take their tracked call's kind. */
  readonly toolKind: string;
  readonly scope: "session" | "turn";
  readonly turnKey: string;
}

export interface AcpClientPolicyGrants {
  readonly recordApproval: (input: AcpApprovalGrantInput) => void;
  readonly allowsExecute: (turnKey: string | null) => boolean;
  readonly allowsWrite: (turnKey: string | null) => boolean;
}

/** ACP cannot link commands or file writes to client RPCs; approved requests grant matching client RPCs for the turn or accepted session. */
export function makeAcpClientPolicyGrants(): AcpClientPolicyGrants {
  let sessionExecute = false;
  let turnExecute: string | null = null;
  let sessionWrite = false;
  let turnWrite: string | null = null;
  return {
    recordApproval: (input) => {
      // Never conflate execute approvals with file-write approvals or vice versa.
      if (input.toolKind === "execute") {
        if (input.scope === "session") {
          sessionExecute = true;
        } else {
          turnExecute = input.turnKey;
        }
        return;
      }
      if (isAcpMutationKind(input.toolKind)) {
        if (input.scope === "session") {
          sessionWrite = true;
        } else {
          turnWrite = input.turnKey;
        }
      }
    },
    allowsExecute: (turnKey) => sessionExecute || (turnKey !== null && turnExecute === turnKey),
    allowsWrite: (turnKey) => sessionWrite || (turnKey !== null && turnWrite === turnKey),
  };
}
