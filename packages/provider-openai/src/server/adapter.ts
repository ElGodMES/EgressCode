import {
  NonNegativeInt,
  PositiveInt,
  TrimmedNonEmptyString,
  type ModelSelection,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2ProviderTurnTokenUsage,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2TurnItem,
  type ProjectId,
  type ProviderApprovalDecision,
  type ProviderThreadId,
  type ProviderTurnId,
  type RuntimeRequestId,
  type ThreadTokenUsageSnapshot,
  type TurnTokenUsage,
} from "@egresscode/contracts";
import * as IdAllocator from "@egresscode/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@egresscode/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@egresscode/provider-core/server/ProviderAdapter";
import { ProviderDriverError } from "@egresscode/provider-core/server/errors";
import { makeProviderFailureTurnItem } from "@egresscode/provider-core/server/failure";
import { ecOrchestrationSystemPrompt } from "@egresscode/provider-core/server/orchestrationInstructions";
import { turnScopedSelectionTransition } from "@egresscode/provider-core/server/selectionTransition";
import type {
  FunctionTool,
  Response as OpenAIResponse,
  ResponseCreateParamsBase,
  ResponseFunctionToolCall,
  ResponseInputItem,
  ResponseStreamEvent,
} from "openai/resources/responses/responses";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { OPENAI_DRIVER_KIND } from "../client.ts";
import {
  makeOpenAIRequestId,
  OpenAIGateError,
  withGatedOpenAIGeneration,
  type OpenAIAccountingService,
} from "./accounting.ts";
import {
  getOpenAIModelProfile,
  isOpenAIModelShutDown,
  type OpenAIModelProfile,
  type OpenAIReasoningEffort,
} from "./catalog.ts";
import {
  OPENAI_COMMAND_DEFAULT_MAX_OUTPUT_BYTES,
  OpenAICommandError,
  OpenAICommandHost,
  type OpenAICommandHostService,
} from "./commandHost.ts";
import type { OpenAIAdapterRuntimeContext } from "./driver.ts";
import {
  buildOpenAIReplayInput,
  canonicalizeOpenAIToolArguments,
  collectUnresolvedInterruptedToolCalls,
  extractOpenAIReplayableOutputItems,
  formatOpenAIHistoryTargetKey,
  hasHistorySecretText,
  layerInMemoryOpenAIHistoryStore,
  makeAssistantMessageHistoryPayload,
  makeFunctionCallHistoryPayload,
  makeFunctionCallOutputHistoryPayload,
  makeSanitizedPendingFunctionCallPayload,
  makeUserMessageHistoryPayload,
  OpenAIHistoryError,
  OpenAIHistoryStore,
  selectCommittedStepReplayEntries,
  type OpenAIExtractedOutputItem,
  type OpenAIHistoryEntry,
  type OpenAIHistoryScope,
  type OpenAIHistoryStoreService,
  type OpenAIUnresolvedToolCall,
} from "./history.ts";
import {
  formatMcpToolResultForOpenAI,
  makeOpenAIMcpClient,
  mcpCredentialsMatch,
  OpenAIMcpError,
  type OpenAIMcpClientSession,
  type OpenAIMcpToolDefinition,
} from "./mcp.ts";
import { calculateOpenAIUsageCost, microUsdToUsd, type OpenAIUsageTokens } from "./pricing.ts";
import {
  OpenAIProviderHost,
  OpenAIProviderHostError,
  type OpenAIProviderHostService,
  type OpenAIThreadAuthority,
} from "./providerHost.ts";
import {
  classifyOpenAISdkError,
  classifyOpenAIStreamFailureCode,
  createOpenAIClient,
  OpenAISdkError,
  OpenAISdkTestTransport,
} from "./sdk.ts";
import {
  authorizeOpenAIToolExecution,
  buildAuthorizedOpenAIFunctionTools,
  isEffectfulOpenAITool,
  OPENAI_LOCAL_RUN_COMMAND_TOOL,
  resolveEffectiveOpenAIRuntimeMode,
  type OpenAIToolPolicyContext,
  type OpenAIToolPolicyDecision,
} from "./toolPolicy.ts";

const DEFAULT_MAX_TOOL_ROUNDS = 25;
const STREAM_DELTA_COALESCE_CHARS = 48;
const STREAM_DELTA_COALESCE_MS = 40;
const MAX_COMMAND_OUTPUT_DISPLAY_CHARS = 32_000;

export const OPENAI_PROVIDER_CAPABILITIES_V2: OrchestrationV2ProviderCapabilities = {
  sessions: {
    supportsMultipleProviderThreadsPerSession: false,
    supportsModelSwitchInSession: true,
    supportsProviderSwitchingViaHandoff: true,
    supportsRuntimeModeSwitchInSession: true,
    pendingRequestsSurviveRestart: false,
  },
  threads: {
    canCreateEmptyThread: true,
    canReadThreadSnapshot: false,
    canRollbackThread: true,
    canForkThread: true,
    canForkFromTurn: true,
    canForkFromSubagentThread: false,
    exposesNativeThreadId: false,
  },
  turns: {
    exposesNativeTurnId: false,
    emitsTurnStarted: true,
    emitsTurnCompleted: true,
    supportsInterrupt: true,
    supportsActiveSteering: false,
    supportsSteeringByInterruptRestart: false,
    supportsQueuedMessages: false,
    terminalStatusQuality: "strong",
  },
  streaming: {
    streamsAssistantText: true,
    streamsReasoning: true,
    streamsToolOutput: true,
    streamsPlanText: false,
    emitsMessageCompleted: true,
  },
  tools: {
    exposesToolItemIds: true,
    emitsToolStarted: true,
    emitsToolCompleted: true,
    emitsToolOutput: true,
    supportsMcpTools: true,
    supportsDynamicToolCallbacks: true,
  },
  approvals: {
    supportsCommandApproval: true,
    supportsFileReadApproval: false,
    supportsFileChangeApproval: true,
    supportsApplyPatchApproval: false,
    approvalsHaveNativeRequestIds: true,
    approvalCallbacksAreLiveOnly: true,
    approvalsCanOriginateFromSubagents: false,
  },
  planning: {
    emitsPlanUpdated: false,
    emitsTodoList: false,
    emitsProposedPlan: false,
    supportsStructuredQuestions: false,
    planDeltasHaveItemIds: false,
  },
  subagents: {
    supportsSubagents: false,
    exposesSubagentThreadIds: false,
    emitsSubagentLifecycle: false,
    canWaitForSubagents: false,
    canCloseSubagents: false,
    canForkSubagentThread: false,
  },
  context: {
    acceptsSystemContext: true,
    acceptsDeveloperContext: true,
    acceptsSyntheticUserContext: true,
    canGenerateSummaries: false,
    canConsumeHandoffSummaries: true,
    supportsDeltaHandoff: true,
    supportsFullThreadHandoff: true,
    maxRecommendedHandoffChars: 64_000,
  },
  checkpointing: {
    appCanCheckpointFilesystem: true,
    supportsNestedCheckpointScopes: false,
    providerCanRollbackConversation: true,
    providerRollbackReturnsSnapshot: false,
    providerCanReadConversationSnapshot: false,
  },
  runtimePolicy: {
    enforcement: "client-boundary",
  },
  identity: {
    nativeThreadIds: "weak",
    nativeTurnIds: "weak",
    nativeItemIds: "strong",
    nativeRequestIds: "strong",
  },
  adaptiveExecution: {
    supportsCompaction: false,
    defaultContextWindowTokens: 1_050_000,
    supportsNativeTaskManagement: false,
    supportsStructuredOutput: false,
    supportsReasoningEffort: true,
    supportsCostTelemetry: true,
    maxConcurrentSubagents: 0,
  },
};

export interface OpenAIAdapterV2Options {
  readonly maxToolRounds?: number | undefined;
  readonly mcpFetch?: typeof globalThis.fetch | undefined;
  readonly mcpToolCallTimeoutMs?: number | undefined;
  readonly historyStore?: OpenAIHistoryStoreService | undefined;
  readonly commandHost?: OpenAICommandHostService | undefined;
  readonly providerHost?: OpenAIProviderHostService | undefined;
}

export type OpenAIAdapterV2Env = Scope.Scope;

const isOpenAIGateError = Schema.is(OpenAIGateError);
const isOpenAISdkError = Schema.is(OpenAISdkError);
const isOpenAIMcpError = Schema.is(OpenAIMcpError);
const isOpenAICommandError = Schema.is(OpenAICommandError);
const isOpenAIHistoryError = Schema.is(OpenAIHistoryError);
const isOpenAIProviderHostError = Schema.is(OpenAIProviderHostError);

interface PendingApprovalResolution {
  readonly requestId: RuntimeRequestId;
  readonly decision: ProviderApprovalDecision;
}

interface PendingApprovalEntry {
  readonly requestId: RuntimeRequestId;
  readonly callId: string;
  readonly runId: ProviderAdapter.ProviderAdapterV2TurnInput["runId"];
  readonly attemptId: ProviderAdapter.ProviderAdapterV2TurnInput["attemptId"];
  readonly toolName: string;
  readonly canonicalArgsJson: string;
  readonly reconciledCallId?: string | undefined;
  readonly decision: Deferred.Deferred<PendingApprovalResolution>;
}

interface ActiveTurnState {
  readonly providerThreadId: ProviderThreadId;
  readonly providerTurnId: ProviderTurnId;
  readonly runId: ProviderAdapter.ProviderAdapterV2TurnInput["runId"];
  readonly attemptId: ProviderAdapter.ProviderAdapterV2TurnInput["attemptId"];
  readonly interruptRequested: Ref.Ref<boolean>;
  readonly cancelInFlightRef: Ref.Ref<(() => void) | undefined>;
  readonly fiberRef: Ref.Ref<Fiber.Fiber<void, never> | undefined>;
}

interface StreamedStepResult {
  readonly responseId: string | null;
  readonly response: OpenAIResponse | null;
  readonly assistantText: string;
  readonly refusalText: string;
  readonly reasoningText: string;
  readonly completed: boolean;
  readonly incomplete: boolean;
  readonly incompleteReason: string | null;
  readonly failedError: OpenAISdkError | null;
  readonly functionCalls: ReadonlyArray<ResponseFunctionToolCall>;
}

function nowUtc(): Effect.Effect<DateTime.Utc> {
  return DateTime.now;
}

function redactErrorText(text: string): string {
  return text
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [REDACTED]")
    .replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, "[REDACTED_API_KEY]")
    .slice(0, 500);
}

function toSafeProviderFailure(cause: unknown): OrchestrationV2ProviderFailure {
  if (isOpenAIGateError(cause)) {
    const isUsageLimit =
      cause.code === "budget_unconfigured_zero_cap" ||
      cause.code === "spend_limit_exceeded" ||
      cause.code === "concurrency_limit_exceeded";
    return {
      class: isUsageLimit ? "usage_limit" : "validation_error",
      message: TrimmedNonEmptyString.make(redactErrorText(cause.detail)),
      code: TrimmedNonEmptyString.make(cause.code),
      retryable: cause.code === "concurrency_limit_exceeded" || cause.code === "stale_policy",
      resetAt: null,
    };
  }
  if (isOpenAISdkError(cause)) {
    const failureClass: OrchestrationV2ProviderFailure["class"] =
      cause.kind === "spend_limit_reached" ||
      cause.kind === "credit_exhausted" ||
      cause.kind === "rate_limited"
        ? "usage_limit"
        : cause.kind === "rejected" ||
            cause.kind === "restricted" ||
            cause.kind === "invalid_api_key"
          ? "permission_error"
          : cause.kind === "unreachable"
            ? "transport_error"
            : cause.kind === "invalid_target"
              ? "validation_error"
              : "provider_error";
    return {
      class: failureClass,
      message: TrimmedNonEmptyString.make(redactErrorText(cause.detail)),
      code: TrimmedNonEmptyString.make(cause.code ?? cause.kind),
      retryable:
        cause.kind === "rate_limited" ||
        cause.kind === "upstream_error" ||
        cause.kind === "unreachable",
      resetAt: null,
    };
  }
  if (isOpenAIMcpError(cause)) {
    return {
      class: cause.code === "credential_mismatch" ? "permission_error" : "provider_error",
      message: TrimmedNonEmptyString.make(redactErrorText(cause.detail)),
      code: TrimmedNonEmptyString.make(`mcp_${cause.code}`),
      retryable: false,
      resetAt: null,
    };
  }
  if (isOpenAICommandError(cause)) {
    return {
      class:
        cause.code === "unauthorized" ||
        cause.code === "forbidden_context" ||
        cause.code === "consent_required" ||
        cause.code === "credential_mismatch"
          ? "permission_error"
          : "provider_error",
      message: TrimmedNonEmptyString.make(redactErrorText(cause.detail)),
      code: TrimmedNonEmptyString.make(`command_${cause.code}`),
      retryable: false,
      resetAt: null,
    };
  }
  if (isOpenAIHistoryError(cause)) {
    const safeOperation =
      cause.operation
        .trim()
        .replace(/[^A-Za-z0-9_-]+/g, "_")
        .slice(0, 64) || "error";
    return {
      class: "provider_error",
      message: TrimmedNonEmptyString.make(redactErrorText(cause.detail)),
      code: TrimmedNonEmptyString.make(`history_${safeOperation}`),
      retryable: false,
      resetAt: null,
    };
  }
  if (isOpenAIProviderHostError(cause)) {
    return {
      class: cause.code === "lineage_unavailable" ? "permission_error" : "provider_error",
      message: TrimmedNonEmptyString.make(redactErrorText(cause.detail)),
      code: TrimmedNonEmptyString.make(`host_${cause.code}`),
      retryable: false,
      resetAt: null,
    };
  }
  if (
    typeof cause === "object" &&
    cause !== null &&
    "_tag" in cause &&
    (cause as { readonly _tag?: unknown })._tag === "ProviderSetupError" &&
    "detail" in cause &&
    typeof (cause as { readonly detail?: unknown }).detail === "string"
  ) {
    return {
      class: "permission_error",
      message: TrimmedNonEmptyString.make(
        redactErrorText((cause as { readonly detail: string }).detail),
      ),
      code: TrimmedNonEmptyString.make("provider_setup_error"),
      retryable: false,
      resetAt: null,
    };
  }
  return {
    class: "provider_error",
    message: TrimmedNonEmptyString.make(
      "OpenAI API turn failed due to an unexpected internal error.",
    ),
    code: TrimmedNonEmptyString.make("openai_turn_failed"),
    retryable: false,
    resetAt: null,
  };
}

function canonicalizeToolArguments(args: Readonly<Record<string, unknown>>): string {
  return canonicalizeOpenAIToolArguments(args);
}

function parseToolArgumentsJson(
  raw: string,
):
  | { readonly ok: true; readonly args: Record<string, unknown>; readonly canonicalJson: string }
  | { readonly ok: false; readonly error: string } {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: true, args: {}, canonicalJson: "{}" };
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { ok: false, error: "Tool arguments must be a JSON object." };
    }
    const args = parsed as Record<string, unknown>;
    return {
      ok: true,
      args,
      canonicalJson: canonicalizeToolArguments(args),
    };
  } catch {
    return { ok: false, error: "Tool arguments contained invalid JSON." };
  }
}

const ALLOWED_RUN_COMMAND_KEYS = new Set(["command", "args", "cwd", "timeoutMs"]);

interface ValidatedRunCommandArgs {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string | undefined;
  readonly timeoutMs: number | undefined;
}

function validateRunCommandArgs(
  rawArgs: Readonly<Record<string, unknown>>,
):
  | { readonly ok: true; readonly value: ValidatedRunCommandArgs }
  | { readonly ok: false; readonly error: string } {
  for (const key of Object.keys(rawArgs)) {
    if (!ALLOWED_RUN_COMMAND_KEYS.has(key)) {
      return { ok: false, error: `Unexpected run_command argument "${key}".` };
    }
  }
  if (typeof rawArgs.command !== "string") {
    return { ok: false, error: 'run_command requires a string "command".' };
  }
  const command = rawArgs.command.trim();
  if (command.length === 0 || /[\r\n\0]/.test(command)) {
    return {
      ok: false,
      error: "run_command executable must be a non-empty single-line command without NUL bytes.",
    };
  }
  let args: Array<string> = [];
  if (rawArgs.args !== undefined) {
    if (!Array.isArray(rawArgs.args)) {
      return { ok: false, error: 'run_command "args" must be an array of strings.' };
    }
    for (const item of rawArgs.args) {
      if (typeof item !== "string" || item.includes("\0")) {
        return {
          ok: false,
          error: 'run_command "args" entries must be strings without NUL bytes.',
        };
      }
    }
    args = [...rawArgs.args];
  }
  let cwd: string | undefined;
  if (rawArgs.cwd !== undefined) {
    if (typeof rawArgs.cwd !== "string" || /[\r\n\0]/.test(rawArgs.cwd)) {
      return {
        ok: false,
        error: 'run_command "cwd" must be a single-line string without NUL bytes.',
      };
    }
    const trimmedCwd = rawArgs.cwd.trim();
    cwd = trimmedCwd.length > 0 ? trimmedCwd : undefined;
  }
  let timeoutMs: number | undefined;
  if (rawArgs.timeoutMs !== undefined) {
    if (
      typeof rawArgs.timeoutMs !== "number" ||
      !Number.isInteger(rawArgs.timeoutMs) ||
      rawArgs.timeoutMs < 100
    ) {
      return { ok: false, error: 'run_command "timeoutMs" must be an integer >= 100.' };
    }
    timeoutMs = rawArgs.timeoutMs;
  }
  return { ok: true, value: { command, args, cwd, timeoutMs } };
}

function createAbortController(): AbortController {
  return new AbortController();
}

function cloneCanonicalToolArguments(canonicalJson: string): Record<string, unknown> {
  return JSON.parse(canonicalJson) as Record<string, unknown>;
}

function cloneValidatedRunCommand(cmd: ValidatedRunCommandArgs): ValidatedRunCommandArgs {
  return {
    command: cmd.command,
    args: [...cmd.args],
    cwd: cmd.cwd,
    timeoutMs: cmd.timeoutMs,
  };
}

function resolveRequestedReasoningEffort(
  profile: OpenAIModelProfile,
  selection: ModelSelection,
):
  | { readonly ok: true; readonly effort: OpenAIReasoningEffort }
  | { readonly ok: false; readonly detail: string } {
  const option = selection.options?.find((entry) => entry.id === "reasoningEffort");
  if (!option || typeof option.value !== "string" || option.value.trim().length === 0) {
    return { ok: true, effort: profile.defaultReasoningEffort };
  }
  const normalized = option.value.trim() as OpenAIReasoningEffort;
  if (!profile.supportedReasoningEfforts.includes(normalized)) {
    return {
      ok: false,
      detail: `Model "${profile.id}" does not support reasoning effort "${option.value}".`,
    };
  }
  return { ok: true, effort: normalized };
}

function buildSystemInstructions(
  input: ProviderAdapter.ProviderAdapterV2TurnInput,
  hasEcMcp: boolean,
  hasDeviceTools: boolean,
  unresolvedInterruptedCalls: ReadonlyArray<OpenAIUnresolvedToolCall> = [],
): string {
  const sections: Array<string> = [];
  sections.push(
    "You are running inside Egress Code via the OpenAI Responses API. Use only the authorized tools declared in this session. Never invent tool results or claim actions you did not perform.",
  );
  if (input.runtimePolicy.interactionMode === "plan") {
    sections.push(
      "Interaction mode is PLAN: inspect and analyze only. Do not attempt file edits or command execution.",
    );
  }
  if (unresolvedInterruptedCalls.length > 0) {
    const callLines = unresolvedInterruptedCalls.map(
      (entry) =>
        `- ${entry.name} (call_id=${entry.callId}${entry.argumentsPreview.length > 0 ? `, args=${entry.argumentsPreview}` : ""})`,
    );
    sections.push(
      [
        "RECOVERY NOTICE: UNCERTAIN PRIOR TOOL EFFECTS:",
        "A previous turn ended (crash, interruption, timeout, or disconnect) while the following effectful tool call(s) were in flight. Their outcome is UNKNOWN and they may have already modified workspace or external state:",
        ...callLines,
        "Do NOT assume these calls failed and do NOT blindly repeat them. Inspect actual state with read-only tools first to reconcile what happened. Repeating an uncertain effect requires explicit user authorization.",
      ].join("\n"),
    );
  }
  if (hasEcMcp) {
    const orchestrationPrompt = ecOrchestrationSystemPrompt(
      true,
      hasDeviceTools,
      false,
      input.adaptiveInstructions,
    );
    if (orchestrationPrompt && orchestrationPrompt.trim().length > 0) {
      sections.push(orchestrationPrompt.trim());
    }
  }
  for (const ctx of input.appContext ?? []) {
    const text = ctx.text.trim();
    if (text.length > 0) {
      sections.push(text);
    }
  }
  return sections.join("\n\n");
}

function normalizeWorkspacePath(path: string | null): string | null {
  if (path === null) return null;
  const trimmed = path.trim().replace(/[\\/]+$/, "");
  return trimmed.length > 0 ? trimmed : null;
}

function threadsShareWorkspace(
  source: OpenAIThreadAuthority | undefined,
  target: OpenAIThreadAuthority | undefined,
  sourceProjectId: ProjectId,
  targetProjectId: ProjectId,
): boolean {
  if (source !== undefined && target !== undefined) {
    const sourceWorktree = normalizeWorkspacePath(source.worktreePath);
    const targetWorktree = normalizeWorkspacePath(target.worktreePath);
    if (sourceWorktree !== null || targetWorktree !== null) {
      return (
        sourceWorktree !== null && targetWorktree !== null && sourceWorktree === targetWorktree
      );
    }
    const sourceRoot = normalizeWorkspacePath(source.workspaceRoot);
    const targetRoot = normalizeWorkspacePath(target.workspaceRoot);
    if (sourceRoot !== null && targetRoot !== null) {
      return sourceRoot === targetRoot;
    }
    return source.projectId === target.projectId;
  }
  return sourceProjectId === targetProjectId;
}

interface OpenAIRecoveryReconciliation {
  readonly requiresRecoveryApproval: boolean;
  readonly reconciledCall: OpenAIUnresolvedToolCall | undefined;
  readonly ambiguousMatch: boolean;
  readonly secretInvolved: boolean;
}

function resolveRecoveryReconciliation(
  toolName: string,
  args: Readonly<Record<string, unknown>>,
  canonicalArgsJson: string,
  unresolvedCalls: ReadonlyArray<OpenAIUnresolvedToolCall>,
  secretHeader?: string | undefined,
): OpenAIRecoveryReconciliation {
  if (!isEffectfulOpenAITool(toolName, args)) {
    return {
      requiresRecoveryApproval: false,
      reconciledCall: undefined,
      ambiguousMatch: false,
      secretInvolved: false,
    };
  }
  const sameToolCalls = unresolvedCalls.filter((entry) => entry.name === toolName);
  if (sameToolCalls.length === 0) {
    return {
      requiresRecoveryApproval: false,
      reconciledCall: undefined,
      ambiguousMatch: false,
      secretInvolved: false,
    };
  }
  const secretInvolved =
    hasHistorySecretText(canonicalArgsJson, secretHeader) ||
    canonicalArgsJson.includes("[REDACTED]") ||
    canonicalArgsJson.includes("[REDACTED_API_KEY]");
  if (secretInvolved) {
    return {
      requiresRecoveryApproval: true,
      reconciledCall: undefined,
      ambiguousMatch: false,
      secretInvolved: true,
    };
  }
  const exactMatches = sameToolCalls.filter(
    (entry) =>
      !entry.argumentsRedacted &&
      entry.canonicalArguments !== null &&
      entry.canonicalArguments === canonicalArgsJson,
  );
  if (exactMatches.length === 1) {
    return {
      requiresRecoveryApproval: true,
      reconciledCall: exactMatches[0],
      ambiguousMatch: false,
      secretInvolved: false,
    };
  }
  return {
    requiresRecoveryApproval: true,
    reconciledCall: undefined,
    ambiguousMatch: exactMatches.length > 1,
    secretInvolved: sameToolCalls.some((entry) => entry.argumentsRedacted),
  };
}

function applyRecoveryApprovalGate(
  toolName: string,
  decision: OpenAIToolPolicyDecision,
  recovery: OpenAIRecoveryReconciliation,
): OpenAIToolPolicyDecision {
  if (decision.decision === "deny" || !recovery.requiresRecoveryApproval) {
    return decision;
  }
  const recoveryReason =
    recovery.reconciledCall !== undefined
      ? `A previous invocation of "${toolName}" (call_id=${recovery.reconciledCall.callId}) ended with an unknown outcome after interruption, timeout, or disconnect. Reconcile workspace state and explicitly authorize repeating this exact action.`
      : recovery.ambiguousMatch
        ? `Multiple previous invocations of "${toolName}" with matching arguments ended with an unknown outcome. Reconcile workspace state before authorizing; ambiguous prior entries will remain flagged.`
        : recovery.secretInvolved
          ? `A previous invocation of "${toolName}" ended with an unknown outcome involving redacted or secret data. Reconcile workspace state before authorizing; the prior entry will remain flagged.`
          : `A previous invocation of "${toolName}" with different arguments ended with an unknown outcome. Reconcile workspace state before authorizing; unrelated prior entries will remain flagged.`;
  if (decision.decision === "require_approval") {
    return {
      ...decision,
      oneShotOnly: true,
      reason: recoveryReason,
    };
  }
  return {
    decision: "require_approval",
    category: decision.category,
    requestKind:
      toolName === OPENAI_LOCAL_RUN_COMMAND_TOOL
        ? "command"
        : toolName === "ec_ws_replace"
          ? "file-change"
          : "permission",
    oneShotOnly: true,
    reason: recoveryReason,
  };
}

function buildUserTurnText(input: ProviderAdapter.ProviderAdapterV2TurnInput): string {
  const parts: Array<string> = [];
  const text = input.message.text.trim();
  if (text.length > 0) {
    parts.push(input.message.text);
  }
  if (input.message.attachments.length > 0) {
    const attachmentNames = input.message.attachments
      .map((attachment) => ("name" in attachment ? attachment.name : "attachment"))
      .join(", ");
    parts.push(`[Attachments referenced: ${attachmentNames}]`);
  }
  return parts.join("\n\n");
}

const MAX_APPROVAL_DIFF_PREVIEW_LINES = 16;
const MAX_APPROVAL_PROMPT_CHARS = 1_600;

function formatBoundedDiffPreview(oldText: string, newText: string): string {
  const lines: Array<string> = [];
  if (oldText.length > 0) {
    const oldLines = oldText.split(/\r?\n/);
    for (const line of oldLines.slice(0, MAX_APPROVAL_DIFF_PREVIEW_LINES)) {
      lines.push(`- ${line}`);
    }
    if (oldLines.length > MAX_APPROVAL_DIFF_PREVIEW_LINES) {
      lines.push(`- ... (${oldLines.length - MAX_APPROVAL_DIFF_PREVIEW_LINES} more lines)`);
    }
  }
  if (newText.length > 0) {
    const newLines = newText.split(/\r?\n/);
    for (const line of newLines.slice(0, MAX_APPROVAL_DIFF_PREVIEW_LINES)) {
      lines.push(`+ ${line}`);
    }
    if (newLines.length > MAX_APPROVAL_DIFF_PREVIEW_LINES) {
      lines.push(`+ ... (${newLines.length - MAX_APPROVAL_DIFF_PREVIEW_LINES} more lines)`);
    }
  }
  return redactErrorText(lines.join("\n"));
}

function buildApprovalPresentation(
  toolName: string,
  args: Readonly<Record<string, unknown>>,
  workspaceRoot: string | null,
  validatedRunCommand?: ValidatedRunCommandArgs,
): { readonly title: string; readonly prompt: string } {
  if (toolName === OPENAI_LOCAL_RUN_COMMAND_TOOL && validatedRunCommand !== undefined) {
    const argv = [validatedRunCommand.command, ...validatedRunCommand.args];
    const cwdDisplay =
      validatedRunCommand.cwd !== undefined
        ? workspaceRoot
          ? `${workspaceRoot} / ${validatedRunCommand.cwd}`
          : validatedRunCommand.cwd
        : (workspaceRoot ?? "(workspace root)");
    const details = [
      `Run unconfined local command`,
      `argv: ${JSON.stringify(argv)}`,
      `cwd: ${cwdDisplay}`,
      ...(validatedRunCommand.timeoutMs !== undefined
        ? [`timeoutMs: ${validatedRunCommand.timeoutMs}`]
        : []),
    ].join("\n");
    return {
      title: `Run local command: ${validatedRunCommand.command}`,
      prompt: details.slice(0, MAX_APPROVAL_PROMPT_CHARS),
    };
  }
  if (toolName === "ec_ws_replace") {
    const filePath = typeof args.path === "string" ? args.path : "(unspecified path)";
    const root =
      typeof args.root === "string" && args.root.trim().length > 0 ? args.root.trim() : null;
    const oldText = typeof args.old === "string" ? args.old : "";
    const newText = typeof args.new === "string" ? args.new : "";
    const isCreate = oldText.length === 0;
    const header = [
      `${isCreate ? "Create" : "Edit"} workspace file via ec_ws_replace: ${filePath}`,
      ...(root ? [`root: ${root}`] : workspaceRoot ? [`root: ${workspaceRoot}`] : []),
      ...(typeof args.line === "number" ? [`line: ${args.line}`] : []),
    ];
    const diff = formatBoundedDiffPreview(oldText, newText);
    const prompt = diff.length > 0 ? `${header.join("\n")}\n${diff}` : header.join("\n");
    return {
      title: `${isCreate ? "Create" : "Edit"} workspace file: ${filePath}`,
      prompt: prompt.slice(0, MAX_APPROVAL_PROMPT_CHARS),
    };
  }
  const canonical = redactErrorText(canonicalizeToolArguments(args));
  const bounded = canonical.length > 480 ? `${canonical.slice(0, 480)}...` : canonical;
  return {
    title: `Approve tool: ${toolName}`,
    prompt: `Approve tool ${toolName}\narguments: ${bounded}`,
  };
}

export const makeOpenAIAdapterV2 = Effect.fn("OpenAIAdapterV2.make")(function* (
  context: OpenAIAdapterRuntimeContext,
  options?: OpenAIAdapterV2Options,
): Effect.fn.Return<
  ProviderAdapter.ProviderAdapterV2["Service"],
  ProviderDriverError,
  OpenAIAdapterV2Env
> {
  const idAllocatorOpt = yield* Effect.serviceOption(IdAllocator.IdAllocatorV2);
  const idAllocator = Option.isSome(idAllocatorOpt)
    ? idAllocatorOpt.value
    : yield* IdAllocator.IdAllocatorV2.pipe(Effect.provide(IdAllocator.layer));
  const mcpSessionsOpt = yield* Effect.serviceOption(McpProviderSessions.McpProviderSessions);
  const mcpSessions = Option.isSome(mcpSessionsOpt)
    ? mcpSessionsOpt.value
    : yield* McpProviderSessions.McpProviderSessions.pipe(
        Effect.provide(McpProviderSessions.layer),
      );
  const sdkTransport = yield* OpenAISdkTestTransport;
  const serviceHistoryStore = Option.getOrUndefined(
    yield* Effect.serviceOption(OpenAIHistoryStore),
  );
  const serviceCommandHost = Option.getOrUndefined(yield* Effect.serviceOption(OpenAICommandHost));
  const serviceProviderHost = Option.getOrUndefined(
    yield* Effect.serviceOption(OpenAIProviderHost),
  );
  const fallbackHistoryStore =
    options?.historyStore ??
    serviceHistoryStore ??
    (yield* OpenAIHistoryStore.pipe(Effect.provide(layerInMemoryOpenAIHistoryStore)));
  const commandHost = options?.commandHost ?? serviceCommandHost;
  const providerHost = options?.providerHost ?? serviceProviderHost;
  const maxToolRounds = Math.max(1, options?.maxToolRounds ?? DEFAULT_MAX_TOOL_ROUNDS);

  const requireAccounting = (
    providerSessionId: ProviderAdapter.ProviderAdapterV2OpenSessionInput["providerSessionId"],
  ): Effect.Effect<OpenAIAccountingService, ProviderAdapter.ProviderAdapterOpenSessionError> =>
    context.accounting !== undefined
      ? Effect.succeed(context.accounting)
      : Effect.fail(
          new ProviderAdapter.ProviderAdapterOpenSessionError({
            driver: OPENAI_DRIVER_KIND,
            providerSessionId,
            cause: new OpenAIGateError({
              code: "accounting_unavailable",
              detail:
                "OpenAI API accounting service is not configured. Refusing unmetered session.",
            }),
          }),
        );

  return {
    instanceId: context.instanceId,
    driver: OPENAI_DRIVER_KIND,
    // Fail closed: OpenAI runs local commands through the shared OpenAICommandHost rather than
    // a dedicated per-session provider process environment.
    isolatesSessionEnvironment: false,
    getCapabilities: () => Effect.succeed(OPENAI_PROVIDER_CAPABILITIES_V2),
    planSelectionTransition: () => Effect.succeed(turnScopedSelectionTransition()),
    openSession: Effect.fn("OpenAIAdapterV2.openSession")(function* (openInput) {
      const accounting = yield* requireAccounting(openInput.providerSessionId);
      const startedAt = yield* nowUtc();
      const eventQueue = yield* Queue.unbounded<
        ProviderAdapter.ProviderAdapterV2Event,
        Cause.Done
      >();
      const sessionStopping = yield* Ref.make(false);
      const sessionClosed = yield* Ref.make(false);
      let isSessionStoppingOrClosed = false;
      const activeTurnRef = yield* Ref.make<ActiveTurnState | undefined>(undefined);
      const pendingApprovalsRef = yield* Ref.make(new Map<string, PendingApprovalEntry>());
      const sessionApprovedFileEditsRef = yield* Ref.make(false);
      const knownThreadsRef = yield* Ref.make(new Map<string, OrchestrationV2ProviderThread>());
      const threadScopeMetaRef = yield* Ref.make(
        new Map<
          string,
          {
            readonly projectId: ProjectId;
            readonly threadId: ProviderAdapter.ProviderAdapterV2OpenSessionInput["threadId"];
          }
        >(),
      );

      const mcpClient: OpenAIMcpClientSession = yield* makeOpenAIMcpClient({
        threadId: openInput.threadId,
        instanceId: context.instanceId,
        fetchImpl: options?.mcpFetch,
        createManagedFetch:
          options?.mcpFetch === undefined ? providerHost?.createLongTimeoutMcpFetch : undefined,
        toolCallTimeoutMs: options?.mcpToolCallTimeoutMs,
      }).pipe(Effect.provideService(McpProviderSessions.McpProviderSessions, mcpSessions));

      const emitEvent = (event: ProviderAdapter.ProviderAdapterV2Event): Effect.Effect<void> =>
        Ref.get(sessionClosed).pipe(
          Effect.flatMap((closed) =>
            closed ? Effect.void : Queue.offer(eventQueue, event).pipe(Effect.asVoid),
          ),
        );

      const sessionCwd =
        openInput.runtimePolicy.cwd && openInput.runtimePolicy.cwd.trim().length > 0
          ? openInput.runtimePolicy.cwd.trim()
          : ".";
      const providerSession: OrchestrationV2ProviderSession = {
        id: openInput.providerSessionId,
        driver: OPENAI_DRIVER_KIND,
        providerInstanceId: context.instanceId,
        status: "ready",
        cwd: TrimmedNonEmptyString.make(sessionCwd),
        model: TrimmedNonEmptyString.make(openInput.modelSelection.model),
        capabilities: OPENAI_PROVIDER_CAPABILITIES_V2,
        extensionStatuses: [],
        createdAt: startedAt,
        updatedAt: startedAt,
        lastError: null,
      };

      yield* emitEvent({
        type: "provider_session.updated",
        driver: OPENAI_DRIVER_KIND,
        providerSession,
      });

      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          isSessionStoppingOrClosed = true;
          yield* Ref.set(sessionStopping, true);
          const pending = yield* Ref.getAndSet(pendingApprovalsRef, new Map());
          for (const entry of pending.values()) {
            yield* Deferred.succeed(entry.decision, {
              requestId: entry.requestId,
              decision: "cancel" as const,
            }).pipe(Effect.ignore);
          }
          const active = yield* Ref.getAndSet(activeTurnRef, undefined);
          if (active !== undefined) {
            yield* Ref.set(active.interruptRequested, true);
            const cancelInFlight = yield* Ref.getAndSet(active.cancelInFlightRef, undefined);
            cancelInFlight?.();
            const fiber = yield* Ref.get(active.fiberRef);
            if (fiber !== undefined) {
              yield* Fiber.interrupt(fiber);
            }
          }
          const stoppedAt = yield* nowUtc();
          yield* emitEvent({
            type: "provider_session.updated",
            driver: OPENAI_DRIVER_KIND,
            providerSession: {
              ...providerSession,
              status: "stopped",
              updatedAt: stoppedAt,
            },
          });
          yield* Ref.set(sessionClosed, true);
          yield* mcpClient.close;
          yield* Queue.end(eventQueue).pipe(Effect.ignore);
        }),
      );

      const targetKey = () => formatOpenAIHistoryTargetKey(context.target);

      const buildHistoryScope = (input: {
        readonly providerThreadId: ProviderThreadId;
        readonly projectId: ProjectId;
        readonly threadId: ProviderAdapter.ProviderAdapterV2OpenSessionInput["threadId"];
      }): OpenAIHistoryScope => ({
        providerThreadId: input.providerThreadId,
        providerInstanceId: context.instanceId,
        projectId: input.projectId,
        threadId: input.threadId,
        targetKey: targetKey(),
      });

      const resolveAuthoritativeProjectId = Effect.fn(
        "OpenAIAdapterV2.resolveAuthoritativeProjectId",
      )(function* (input: {
        readonly threadId: ProviderAdapter.ProviderAdapterV2OpenSessionInput["threadId"];
        readonly providerThreadId?: ProviderThreadId | undefined;
      }): Effect.fn.Return<ProjectId, OpenAIProviderHostError> {
        if (providerHost !== undefined) {
          const identity = yield* providerHost.resolveThreadIdentity(input.threadId);
          return identity.projectId;
        }
        if (input.providerThreadId !== undefined) {
          const cached = (yield* Ref.get(threadScopeMetaRef)).get(String(input.providerThreadId));
          if (cached !== undefined && cached.threadId === input.threadId) {
            return cached.projectId;
          }
        }
        return yield* new OpenAIProviderHostError({
          code: "host_unavailable",
          detail:
            "Authoritative project identity is unavailable for OpenAI thread history operation.",
        });
      });

      const ensureThread: ProviderAdapter.ProviderAdapterV2SessionRuntime["ensureThread"] =
        Effect.fn("OpenAIAdapterV2.ensureThread")(function* (input) {
          const now = yield* nowUtc();
          const existing = input.existingProviderThread;
          if (existing !== undefined && !input.forceNewNativeThread) {
            const attached: OrchestrationV2ProviderThread = {
              ...existing,
              providerSessionId: openInput.providerSessionId,
              status: existing.status === "not_loaded" ? "idle" : existing.status,
              updatedAt: now,
            };
            yield* Ref.update(knownThreadsRef, (map) =>
              new Map(map).set(String(attached.id), attached),
            );
            yield* emitEvent({
              type: "provider_thread.updated",
              driver: OPENAI_DRIVER_KIND,
              providerThread: attached,
            });
            return attached;
          }

          const nativeThreadId =
            !input.forceNewNativeThread && openInput.initialNativeThreadId
              ? openInput.initialNativeThreadId
              : `openai_${input.threadId}_${DateTime.toEpochMillis(now)}`;
          const providerThreadId = IdAllocator.derive.providerThread({
            driver: OPENAI_DRIVER_KIND,
            nativeThreadId,
            providerInstanceId: context.instanceId,
          });
          const created: OrchestrationV2ProviderThread = {
            id: providerThreadId,
            driver: OPENAI_DRIVER_KIND,
            providerInstanceId: context.instanceId,
            providerSessionId: openInput.providerSessionId,
            appThreadId: input.threadId,
            ownerNodeId: null,
            nativeThreadRef: {
              driver: OPENAI_DRIVER_KIND,
              nativeId: TrimmedNonEmptyString.make(nativeThreadId),
              strength: "weak",
            },
            nativeConversationHeadRef: null,
            status: "idle",
            firstRunOrdinal: null,
            lastRunOrdinal: null,
            handoffIds: [],
            forkedFrom: null,
            pendingBackgroundTasks: [],
            contextUsage: null,
            nativeMetadata: null,
            goal: null,
            createdAt: now,
            updatedAt: now,
          };
          yield* Ref.update(knownThreadsRef, (map) =>
            new Map(map).set(String(created.id), created),
          );
          yield* emitEvent({
            type: "provider_thread.updated",
            driver: OPENAI_DRIVER_KIND,
            providerThread: created,
          });
          return created;
        });

      const resumeThread: ProviderAdapter.ProviderAdapterV2SessionRuntime["resumeThread"] =
        Effect.fn("OpenAIAdapterV2.resumeThread")(function* (input) {
          const now = yield* nowUtc();
          const resumed: OrchestrationV2ProviderThread = {
            ...input.providerThread,
            providerSessionId: openInput.providerSessionId,
            status: "idle",
            updatedAt: now,
          };
          yield* Ref.update(knownThreadsRef, (map) =>
            new Map(map).set(String(resumed.id), resumed),
          );
          yield* emitEvent({
            type: "provider_thread.updated",
            driver: OPENAI_DRIVER_KIND,
            providerThread: resumed,
          });
          return resumed;
        });

      const injectHistory: NonNullable<
        ProviderAdapter.ProviderAdapterV2SessionRuntime["injectHistory"]
      > = Effect.fn("OpenAIAdapterV2.injectHistory")(function* (input) {
        const threadId = input.providerThread.appThreadId ?? openInput.threadId;
        const projectId = yield* resolveAuthoritativeProjectId({
          threadId,
          providerThreadId: input.providerThread.id,
        }).pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterProtocolError({
                driver: OPENAI_DRIVER_KIND,
                detail: cause.detail,
                payload: undefined,
              }),
          ),
        );
        const scope = buildHistoryScope({
          providerThreadId: input.providerThread.id,
          projectId,
          threadId,
        });
        yield* Ref.update(threadScopeMetaRef, (map) =>
          new Map(map).set(String(input.providerThread.id), { projectId, threadId }),
        );

        const existing = yield* fallbackHistoryStore.load(scope).pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterProtocolError({
                driver: OPENAI_DRIVER_KIND,
                detail: cause.detail,
                payload: undefined,
              }),
          ),
        );
        const targetRunOrdinal = existing.reduce(
          (max, entry) => Math.max(max, entry.runOrdinal),
          0,
        );
        let index = existing.reduce((max, entry) => Math.max(max, entry.itemIndex), -1) + 1;
        const nowMs = yield* Clock.currentTimeMillis;
        const entries: Array<OpenAIHistoryEntry> = [];

        if (input.context.trim().length > 0) {
          entries.push({
            providerTurnId: null,
            runOrdinal: targetRunOrdinal,
            itemIndex: index++,
            itemKind: "handoff",
            callId: null,
            status: "committed",
            payload: makeUserMessageHistoryPayload(input.context),
            createdAtMs: nowMs,
          });
        }
        for (const msg of input.messages) {
          if (msg.text.trim().length === 0) continue;
          entries.push({
            providerTurnId: null,
            runOrdinal: targetRunOrdinal,
            itemIndex: index++,
            itemKind: msg.role === "assistant" ? "assistant_message" : "user_message",
            callId: null,
            status: "committed",
            payload:
              msg.role === "assistant"
                ? makeAssistantMessageHistoryPayload(msg.text)
                : makeUserMessageHistoryPayload(msg.text),
            createdAtMs: nowMs,
          });
        }

        if (entries.length > 0) {
          yield* fallbackHistoryStore
            .append({
              scope,
              entries,
            })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterProtocolError({
                    driver: OPENAI_DRIVER_KIND,
                    detail: cause.detail,
                    payload: undefined,
                  }),
              ),
            );
        }
        return true;
      });

      const rollbackThread: ProviderAdapter.ProviderAdapterV2SessionRuntime["rollbackThread"] =
        Effect.fn("OpenAIAdapterV2.rollbackThread")(function* (input) {
          const threadId = input.providerThread.appThreadId ?? openInput.threadId;
          const projectId = yield* resolveAuthoritativeProjectId({
            threadId,
            providerThreadId: input.providerThread.id,
          }).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterRollbackThreadError({
                  driver: OPENAI_DRIVER_KIND,
                  providerThreadId: input.providerThread.id,
                  checkpointId: input.target.checkpointId,
                  cause,
                }),
            ),
          );
          yield* Ref.update(threadScopeMetaRef, (map) =>
            new Map(map).set(String(input.providerThread.id), { projectId, threadId }),
          );
          yield* fallbackHistoryStore
            .rollback({
              scope: buildHistoryScope({
                providerThreadId: input.providerThread.id,
                projectId,
                threadId,
              }),
              keepThroughRunOrdinal: input.target.appRunOrdinal,
              ...(input.target.type === "provider_turn"
                ? { keepThroughProviderTurnId: input.target.providerTurn.id }
                : {}),
            })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterRollbackThreadError({
                    driver: OPENAI_DRIVER_KIND,
                    providerThreadId: input.providerThread.id,
                    checkpointId: input.target.checkpointId,
                    cause,
                  }),
              ),
            );
          const now = yield* nowUtc();
          const updatedThread: OrchestrationV2ProviderThread = {
            ...input.providerThread,
            lastRunOrdinal:
              input.target.appRunOrdinal > 0 ? PositiveInt.make(input.target.appRunOrdinal) : null,
            updatedAt: now,
          };
          yield* emitEvent({
            type: "provider_thread.updated",
            driver: OPENAI_DRIVER_KIND,
            providerThread: updatedThread,
          });
          const keptProviderTurns =
            input.target.type === "thread_start"
              ? []
              : (() => {
                  const targetTurn = input.target.providerTurn;
                  const targetIndex = input.providerThreadTurns.findIndex(
                    (turn) => turn.id === targetTurn.id,
                  );
                  if (targetIndex >= 0) {
                    return input.providerThreadTurns.filter(
                      (turn, index) =>
                        turn.ordinal < targetTurn.ordinal ||
                        (turn.ordinal === targetTurn.ordinal && index <= targetIndex),
                    );
                  }
                  return input.providerThreadTurns.filter(
                    (turn) => turn.ordinal <= targetTurn.ordinal,
                  );
                })();
          return {
            providerThread: updatedThread,
            providerTurns: keptProviderTurns,
            messages: [],
            runtimeRequests: [],
          };
        });

      const forkThread: ProviderAdapter.ProviderAdapterV2SessionRuntime["forkThread"] = Effect.fn(
        "OpenAIAdapterV2.forkThread",
      )(function* (input) {
        const now = yield* nowUtc();
        const nativeThreadId = `openai_${input.targetThreadId}_fork_${DateTime.toEpochMillis(now)}`;
        const targetProviderThreadId = IdAllocator.derive.providerThread({
          driver: OPENAI_DRIVER_KIND,
          nativeThreadId,
          providerInstanceId: context.instanceId,
        });
        const sourceThreadId = input.sourceProviderThread.appThreadId ?? openInput.threadId;
        const sourceProjectId = yield* resolveAuthoritativeProjectId({
          threadId: sourceThreadId,
          providerThreadId: input.sourceProviderThread.id,
        }).pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterForkThreadError({
                driver: OPENAI_DRIVER_KIND,
                providerThreadId: input.sourceProviderThread.id,
                cause,
              }),
          ),
        );
        const targetProjectId =
          providerHost !== undefined
            ? yield* providerHost.resolveThreadIdentity(input.targetThreadId).pipe(
                Effect.map((identity) => identity.projectId),
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterForkThreadError({
                      driver: OPENAI_DRIVER_KIND,
                      providerThreadId: input.sourceProviderThread.id,
                      cause,
                    }),
                ),
              )
            : sourceProjectId;

        const sourceAuthority =
          providerHost !== undefined
            ? Option.getOrUndefined(
                yield* providerHost.resolveThreadAuthority(sourceThreadId).pipe(Effect.option),
              )
            : undefined;
        const targetAuthority =
          providerHost !== undefined
            ? Option.getOrUndefined(
                yield* providerHost
                  .resolveThreadAuthority(input.targetThreadId)
                  .pipe(Effect.option),
              )
            : undefined;
        const preserveUnresolvedInterruptedCalls = threadsShareWorkspace(
          sourceAuthority,
          targetAuthority,
          sourceProjectId,
          targetProjectId,
        );

        yield* fallbackHistoryStore
          .fork({
            sourceScope: buildHistoryScope({
              providerThreadId: input.sourceProviderThread.id,
              projectId: sourceProjectId,
              threadId: sourceThreadId,
            }),
            targetScope: buildHistoryScope({
              providerThreadId: targetProviderThreadId,
              projectId: targetProjectId,
              threadId: input.targetThreadId,
            }),
            preserveUnresolvedInterruptedCalls,
            ...(input.providerTurnId !== undefined
              ? { throughProviderTurnId: input.providerTurnId }
              : {}),
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterForkThreadError({
                  driver: OPENAI_DRIVER_KIND,
                  providerThreadId: input.sourceProviderThread.id,
                  cause,
                }),
            ),
          );

        const forked: OrchestrationV2ProviderThread = {
          id: targetProviderThreadId,
          driver: OPENAI_DRIVER_KIND,
          providerInstanceId: context.instanceId,
          providerSessionId: openInput.providerSessionId,
          appThreadId: input.targetThreadId,
          ownerNodeId: input.ownerNodeId ?? null,
          nativeThreadRef: {
            driver: OPENAI_DRIVER_KIND,
            nativeId: TrimmedNonEmptyString.make(nativeThreadId),
            strength: "weak",
          },
          nativeConversationHeadRef: null,
          status: "idle",
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          handoffIds: [],
          forkedFrom: {
            providerThreadId: input.sourceProviderThread.id,
            ...(input.providerTurnId ? { providerTurnId: input.providerTurnId } : {}),
          },
          pendingBackgroundTasks: [],
          contextUsage: null,
          nativeMetadata: null,
          goal: null,
          createdAt: now,
          updatedAt: now,
        };
        yield* Ref.update(threadScopeMetaRef, (map) =>
          new Map(map).set(String(forked.id), {
            projectId: targetProjectId,
            threadId: input.targetThreadId,
          }),
        );
        yield* emitEvent({
          type: "provider_thread.updated",
          driver: OPENAI_DRIVER_KIND,
          providerThread: forked,
        });
        return forked;
      });

      const respondToRuntimeRequest: ProviderAdapter.ProviderAdapterV2SessionRuntime["respondToRuntimeRequest"] =
        Effect.fn("OpenAIAdapterV2.respondToRuntimeRequest")(function* (input) {
          const pending = (yield* Ref.get(pendingApprovalsRef)).get(String(input.requestId));
          if (pending === undefined) {
            return yield* new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
              driver: OPENAI_DRIVER_KIND,
              requestId: input.requestId,
              cause: new Error(`No live pending OpenAI approval request ${input.requestId}.`),
            });
          }
          const decision: ProviderApprovalDecision = input.decision ?? "decline";
          yield* Deferred.succeed(pending.decision, {
            requestId: input.requestId,
            decision,
          }).pipe(Effect.ignore);
        });

      const interruptTurn: ProviderAdapter.ProviderAdapterV2SessionRuntime["interruptTurn"] =
        Effect.fn("OpenAIAdapterV2.interruptTurn")(function* (input) {
          const active = yield* Ref.get(activeTurnRef);
          if (
            active === undefined ||
            active.providerThreadId !== input.providerThread.id ||
            active.providerTurnId !== input.providerTurnId
          ) {
            return;
          }
          yield* Ref.set(active.interruptRequested, true);
          const cancelInFlight = yield* Ref.getAndSet(active.cancelInFlightRef, undefined);
          cancelInFlight?.();
          const pending = yield* Ref.get(pendingApprovalsRef);
          for (const entry of pending.values()) {
            if (entry.runId === active.runId) {
              yield* Deferred.succeed(entry.decision, {
                requestId: entry.requestId,
                decision: "cancel" as const,
              }).pipe(Effect.ignore);
            }
          }
          const fiber = yield* Ref.get(active.fiberRef);
          if (fiber !== undefined) {
            yield* Effect.forkDetach(Fiber.interrupt(fiber));
          }
        });

      const runTurnLoop = Effect.fn("OpenAIAdapterV2.runTurnLoop")(
        function* (
          input: ProviderAdapter.ProviderAdapterV2TurnInput,
          providerTurnId: ProviderTurnId,
          activeState: ActiveTurnState,
        ): Effect.fn.Return<void, never> {
          const turnStartedAt = yield* nowUtc();
          const runOrdinal = PositiveInt.make(Math.max(1, Math.trunc(input.runOrdinal)));
          const turnOrdinal = PositiveInt.make(Math.max(1, Math.trunc(input.providerTurnOrdinal)));
          let nextItemOrdinal = 0;
          const allocateOrdinal = () => NonNegativeInt.make(nextItemOrdinal++);
          let terminalEmitted = false;
          let activeThreadState: OrchestrationV2ProviderThread = {
            ...input.providerThread,
            providerSessionId: openInput.providerSessionId,
            status: "active",
            firstRunOrdinal: input.providerThread.firstRunOrdinal ?? runOrdinal,
            lastRunOrdinal: runOrdinal,
            updatedAt: turnStartedAt,
          };

          let cumulativeInputTokens = 0;
          let cumulativeOutputTokens = 0;
          let cumulativeCachedInputTokens = 0;
          let cumulativeCacheWriteTokens = 0;
          let cumulativeReasoningTokens = 0;
          let cumulativeCostMicroUsd = 0;
          let settledStepCount = 0;
          let unsettledStepCount = 0;
          let totalToolUses = 0;
          let latestContextUsage: OrchestrationV2ProviderTurnTokenUsage | undefined;
          let activeModelId: string | undefined;

          const buildTurnTokenUsage = (): TurnTokenUsage | undefined => {
            if (settledStepCount === 0 && unsettledStepCount === 0) return undefined;
            const usageStatus =
              settledStepCount > 0 && unsettledStepCount === 0
                ? ("complete" as const)
                : settledStepCount > 0
                  ? ("partial" as const)
                  : ("unavailable" as const);
            const common = {
              usageScope: "main_agent" as const,
              hasSubagents: false,
              ...(cumulativeCachedInputTokens > 0
                ? { cachedInputTokens: NonNegativeInt.make(cumulativeCachedInputTokens) }
                : {}),
              ...(cumulativeCacheWriteTokens > 0
                ? { cacheCreationTokens: NonNegativeInt.make(cumulativeCacheWriteTokens) }
                : {}),
              ...(cumulativeReasoningTokens > 0
                ? { reasoningTokens: NonNegativeInt.make(cumulativeReasoningTokens) }
                : {}),
              ...(activeModelId ? { models: [TrimmedNonEmptyString.make(activeModelId)] } : {}),
              ...(settledStepCount > 0
                ? {
                    cost: {
                      amount: microUsdToUsd(cumulativeCostMicroUsd),
                      currency: TrimmedNonEmptyString.make("USD"),
                    },
                  }
                : {}),
            };
            if (usageStatus === "complete") {
              return {
                ...common,
                usageStatus: "complete",
                inputTokens: NonNegativeInt.make(cumulativeInputTokens),
                outputTokens: NonNegativeInt.make(cumulativeOutputTokens),
              };
            }
            return {
              ...common,
              usageStatus,
              ...(settledStepCount > 0
                ? {
                    inputTokens: NonNegativeInt.make(cumulativeInputTokens),
                    outputTokens: NonNegativeInt.make(cumulativeOutputTokens),
                  }
                : {}),
            };
          };

          const buildProviderTurn = (
            status: OrchestrationV2ProviderTurn["status"],
            completedAt: DateTime.Utc | null,
          ): OrchestrationV2ProviderTurn => {
            const turnTokenUsage = buildTurnTokenUsage();
            return {
              id: providerTurnId,
              providerThreadId: input.providerThread.id,
              nodeId: input.rootNodeId,
              runAttemptId: input.attemptId,
              nativeTurnRef: {
                driver: OPENAI_DRIVER_KIND,
                nativeId: TrimmedNonEmptyString.make(String(providerTurnId)),
                strength: "weak",
              },
              ordinal: turnOrdinal,
              status,
              startedAt: turnStartedAt,
              completedAt,
              ...(latestContextUsage ? { tokenUsage: latestContextUsage } : {}),
              ...(turnTokenUsage ? { turnTokenUsage } : {}),
              ...(activeModelId ? { model: TrimmedNonEmptyString.make(activeModelId) } : {}),
            };
          };

          const emitTerminalOnce = Effect.fn("OpenAIAdapterV2.emitTerminalOnce")(function* (
            outcome:
              | {
                  readonly status: "completed" | "interrupted" | "cancelled";
                  readonly reason?: string;
                }
              | { readonly status: "failed"; readonly failure: OrchestrationV2ProviderFailure },
          ): Effect.fn.Return<void> {
            if (terminalEmitted) return;
            terminalEmitted = true;
            const finishedAt = yield* nowUtc();
            activeThreadState = {
              ...activeThreadState,
              status: outcome.status === "failed" ? "error" : "idle",
              updatedAt: finishedAt,
            };
            yield* emitEvent({
              type: "provider_turn.updated",
              driver: OPENAI_DRIVER_KIND,
              threadId: input.threadId,
              providerTurn: buildProviderTurn(outcome.status, finishedAt),
            });
            yield* emitEvent({
              type: "provider_thread.updated",
              driver: OPENAI_DRIVER_KIND,
              providerThread: activeThreadState,
            });
            if (outcome.status === "failed") {
              const failureItemOrdinal = PositiveInt.make(Math.max(1, nextItemOrdinal + 1));
              const errorItem = makeProviderFailureTurnItem({
                driver: OPENAI_DRIVER_KIND,
                threadId: input.threadId,
                runId: input.runId,
                nodeId: input.rootNodeId,
                providerThreadId: input.providerThread.id,
                providerTurnId,
                itemOrdinal: failureItemOrdinal,
                failure: outcome.failure,
                occurredAt: finishedAt,
              });
              yield* emitEvent({
                type: "turn_item.updated",
                driver: OPENAI_DRIVER_KIND,
                turnItem: errorItem,
              });
              yield* emitEvent({
                type: "turn.terminal",
                driver: OPENAI_DRIVER_KIND,
                providerThreadId: input.providerThread.id,
                providerTurnId,
                runOrdinal,
                failureItemOrdinal,
                status: "failed",
                failure: outcome.failure,
                threadDisposition: "reusable",
              });
            } else {
              yield* emitEvent({
                type: "turn.terminal",
                driver: OPENAI_DRIVER_KIND,
                providerThreadId: input.providerThread.id,
                providerTurnId,
                runOrdinal,
                status: outcome.status,
                failure: null,
                ...(outcome.reason ? { reason: outcome.reason } : {}),
                threadDisposition: "reusable",
              });
            }
          });

          yield* emitEvent({
            type: "provider_thread.updated",
            driver: OPENAI_DRIVER_KIND,
            providerThread: activeThreadState,
          });
          yield* emitEvent({
            type: "provider_turn.updated",
            driver: OPENAI_DRIVER_KIND,
            threadId: input.threadId,
            providerTurn: buildProviderTurn("running", null),
          });

          const execution = Effect.gen(function* () {
            const nowMs = yield* Clock.currentTimeMillis;
            const discoveredCatalog = context.getDiscoveredCatalog();
            const discoveredEntry = discoveredCatalog.find(
              (entry) => entry.profile.id === input.modelSelection.model,
            );
            if (!discoveredEntry || isOpenAIModelShutDown(discoveredEntry.shutdownDate, nowMs)) {
              return yield* new OpenAIGateError({
                code: "unknown_model_pricing",
                detail: `Model "${input.modelSelection.model}" is not an active discovered priced model for this OpenAI API instance.`,
              });
            }
            const profile = discoveredEntry.profile;
            activeModelId = profile.id;

            const effortResolution = resolveRequestedReasoningEffort(profile, input.modelSelection);
            if (!effortResolution.ok) {
              return yield* new OpenAIGateError({
                code: "invalid_request",
                detail: effortResolution.detail,
              });
            }
            const reasoningEffort = effortResolution.effort;

            // Connect authenticated EC MCP session when issued by ProviderSessionManager.
            let mcpAvailable = false;
            let mcpCatalog: ReadonlyArray<OpenAIMcpToolDefinition> = [];
            let mcpCredential = yield* mcpClient.getCredential().pipe(
              Effect.asSome,
              Effect.catchTags({
                OpenAIMcpError: (err) =>
                  err.code === "session_unavailable" ? Effect.succeedNone : Effect.fail(err),
              }),
            );
            if (Option.isSome(mcpCredential)) {
              const init = yield* mcpClient.ensureInitialized();
              mcpCredential = Option.some(init.credential);
              mcpCatalog = init.tools;
              mcpAvailable = true;
            }

            const historyScope = buildHistoryScope({
              providerThreadId: input.providerThread.id,
              projectId: input.appThread.projectId,
              threadId: input.threadId,
            });
            yield* Ref.update(threadScopeMetaRef, (map) =>
              new Map(map).set(String(input.providerThread.id), {
                projectId: input.appThread.projectId,
                threadId: input.threadId,
              }),
            );

            const persistedEntries = yield* fallbackHistoryStore.load(historyScope);
            let unresolvedInterruptedCalls =
              collectUnresolvedInterruptedToolCalls(persistedEntries);
            const conversationInput: Array<ResponseInputItem> =
              buildOpenAIReplayInput(persistedEntries);
            let historyItemIndex =
              persistedEntries.reduce((max, entry) => Math.max(max, entry.itemIndex), -1) + 1;

            const userText = buildUserTurnText(input);
            if (userText.length > 0 && input.resume !== true) {
              const userPayload = makeUserMessageHistoryPayload(userText);
              conversationInput.push(userPayload);
              yield* fallbackHistoryStore.append({
                scope: historyScope,
                entries: [
                  {
                    providerTurnId,
                    runOrdinal: Number(runOrdinal),
                    itemIndex: historyItemIndex++,
                    itemKind: "user_message",
                    callId: null,
                    status: "committed",
                    payload: userPayload,
                    createdAtMs: nowMs,
                  },
                ],
              });
            } else if (input.resume === true && conversationInput.length === 0) {
              return yield* new OpenAIGateError({
                code: "invalid_request",
                detail:
                  "Cannot resume OpenAI API turn without prior persisted conversation history.",
              });
            }

            const resolveLiveAuthority = Effect.fnUntraced(function* (): Effect.fn.Return<
              OpenAIThreadAuthority | undefined,
              OpenAIProviderHostError
            > {
              if (providerHost === undefined) return undefined;
              const authority = yield* providerHost.resolveThreadAuthority(input.threadId);
              if (authority.projectId !== input.appThread.projectId) {
                return yield* new OpenAIProviderHostError({
                  code: "host_unavailable",
                  detail: "Live thread project identity does not match the active turn.",
                });
              }
              return authority;
            });

            const buildPolicyContext = Effect.fnUntraced(function* (): Effect.fn.Return<
              {
                readonly policy: OpenAIToolPolicyContext;
                readonly workspaceRoot: string | null;
                readonly deleted: boolean;
              },
              OpenAIProviderHostError
            > {
              const authority = yield* resolveLiveAuthority();
              const cred = Option.getOrUndefined(mcpCredential);
              const approvedSessionFileEdits = yield* Ref.get(sessionApprovedFileEditsRef);
              const isSubagent =
                cred?.subagent === true ||
                authority?.isSubagent === true ||
                input.appThread.lineage.relationshipToParent === "subagent" ||
                input.appThread.delegatedFrom != null;
              const delegatedRole =
                cred?.delegatedRole ?? input.adaptiveInstructions?.delegatedRole;
              const ancestorRoles = authority?.delegatedRoles ?? [];
              const effectiveRuntimeMode =
                authority !== undefined
                  ? resolveEffectiveOpenAIRuntimeMode(
                      resolveEffectiveOpenAIRuntimeMode(
                        input.runtimePolicy.runtimeMode,
                        input.runtimePolicy.maxRuntimeMode,
                      ),
                      authority.runtimeMode,
                    )
                  : input.runtimePolicy.runtimeMode;
              const effectiveInteractionMode =
                input.runtimePolicy.interactionMode === "plan" ||
                authority?.interactionMode === "plan"
                  ? "plan"
                  : input.runtimePolicy.interactionMode;
              const isIndependentReviewer =
                authority?.isIndependentReviewer === true ||
                delegatedRole?.toLowerCase() === "reviewer" ||
                delegatedRole?.toLowerCase() === "security-reviewer";
              const policy: OpenAIToolPolicyContext = {
                runtimeMode: effectiveRuntimeMode,
                maxRuntimeMode: input.runtimePolicy.maxRuntimeMode,
                interactionMode: effectiveInteractionMode,
                subagent: isSubagent,
                delegatedRole,
                ancestorRoles,
                isIndependentReviewer,
                isLinkedEnvironment:
                  authority?.isLinkedEnvironment === true ||
                  input.appThread.linkOrigin != null ||
                  input.appThread.delegatedFrom != null,
                isIsolatedWorkspace:
                  authority?.isIsolatedWorkspace === true || input.appThread.worktreePath !== null,
                hasCommandHost: commandHost !== undefined && mcpAvailable,
                allowedMarketplaceIds: cred?.allowedMarketplaceIds,
                approvedSessionFileEdits,
              };
              return {
                policy,
                workspaceRoot: authority?.workspaceRoot ?? sessionCwd,
                deleted: authority?.deleted === true,
              };
            });

            const requestToolApproval = Effect.fn("OpenAIAdapterV2.requestToolApproval")(
              function* (approvalInput: {
                readonly toolName: string;
                readonly callId: string;
                readonly args: Readonly<Record<string, unknown>>;
                readonly canonicalArgsJson: string;
                readonly reconciledCallId?: string | undefined;
                readonly requestKind:
                  | "command"
                  | "file-change"
                  | "permission"
                  | "file-read"
                  | "mcp-elicitation";
                readonly oneShotOnly: boolean;
                readonly reason: string;
                readonly workspaceRoot: string | null;
                readonly validatedRunCommand?: ValidatedRunCommandArgs | undefined;
              }): Effect.fn.Return<
                ProviderApprovalDecision,
                ProviderAdapter.ProviderAdapterProtocolError
              > {
                const requestId = yield* idAllocator.allocate
                  .runtimeRequest({
                    driver: OPENAI_DRIVER_KIND,
                    providerTurnId,
                    nativeRequestId: approvalInput.callId,
                  })
                  .pipe(
                    Effect.mapError(
                      (cause) =>
                        new ProviderAdapter.ProviderAdapterProtocolError({
                          driver: OPENAI_DRIVER_KIND,
                          detail: cause.message,
                          payload: undefined,
                        }),
                    ),
                  );
                const approvalNow = yield* nowUtc();
                const nodeId = IdAllocator.derive.approvalNode({ requestId });
                const itemId = IdAllocator.derive.approvalTurnItem({ requestId });
                const decisionDeferred = yield* Deferred.make<PendingApprovalResolution>();
                const pendingEntry: PendingApprovalEntry = {
                  requestId,
                  callId: approvalInput.callId,
                  runId: input.runId,
                  attemptId: input.attemptId,
                  toolName: approvalInput.toolName,
                  canonicalArgsJson: approvalInput.canonicalArgsJson,
                  ...(approvalInput.reconciledCallId !== undefined
                    ? { reconciledCallId: approvalInput.reconciledCallId }
                    : {}),
                  decision: decisionDeferred,
                };

                yield* Ref.update(pendingApprovalsRef, (current) => {
                  const next = new Map(current);
                  next.set(String(requestId), pendingEntry);
                  return next;
                });

                const presentation = buildApprovalPresentation(
                  approvalInput.toolName,
                  approvalInput.args,
                  approvalInput.workspaceRoot,
                  approvalInput.validatedRunCommand,
                );
                const approvalOptions = approvalInput.oneShotOnly
                  ? [
                      {
                        decision: "accept" as const,
                        label: TrimmedNonEmptyString.make("Allow once"),
                      },
                      {
                        decision: "decline" as const,
                        label: TrimmedNonEmptyString.make("Decline"),
                      },
                    ]
                  : undefined;
                const node: OrchestrationV2ExecutionNode = {
                  id: nodeId,
                  threadId: input.threadId,
                  runId: input.runId,
                  parentNodeId: input.rootNodeId,
                  rootNodeId: input.rootNodeId,
                  providerThreadId: input.providerThread.id,
                  providerTurnId,
                  nativeItemRef: {
                    driver: OPENAI_DRIVER_KIND,
                    nativeId: TrimmedNonEmptyString.make(approvalInput.callId),
                    strength: "strong",
                  },
                  kind: "approval_request",
                  status: "waiting",
                  countsForRun: false,
                  runtimeRequestId: requestId,
                  checkpointScopeId: null,
                  startedAt: approvalNow,
                  completedAt: null,
                };
                const turnItem: OrchestrationV2TurnItem = {
                  id: itemId,
                  threadId: input.threadId,
                  runId: input.runId,
                  nodeId,
                  providerThreadId: input.providerThread.id,
                  providerTurnId,
                  nativeItemRef: node.nativeItemRef,
                  parentItemId: null,
                  ordinal: allocateOrdinal(),
                  status: "waiting",
                  title: presentation.title,
                  startedAt: approvalNow,
                  completedAt: null,
                  updatedAt: approvalNow,
                  type: "approval_request",
                  requestId,
                  requestKind: approvalInput.requestKind,
                  prompt: presentation.prompt,
                  reason: approvalInput.reason,
                  ...(approvalOptions !== undefined ? { options: approvalOptions } : {}),
                };
                const runtimeRequest: OrchestrationV2RuntimeRequest = {
                  id: requestId,
                  nodeId,
                  providerTurnId,
                  nativeRequestRef: node.nativeItemRef,
                  kind: approvalInput.requestKind,
                  status: "pending",
                  responseCapability: {
                    type: "live",
                    providerSessionId: openInput.providerSessionId,
                    supportsFeedback: false,
                  },
                  createdAt: approvalNow,
                  resolvedAt: null,
                };

                yield* emitEvent({
                  type: "node.updated",
                  driver: OPENAI_DRIVER_KIND,
                  node,
                });
                yield* emitEvent({
                  type: "turn_item.updated",
                  driver: OPENAI_DRIVER_KIND,
                  turnItem,
                });
                yield* emitEvent({
                  type: "runtime_request.updated",
                  driver: OPENAI_DRIVER_KIND,
                  threadId: input.threadId,
                  runtimeRequest,
                });

                const resolved = yield* Deferred.await(decisionDeferred).pipe(
                  Effect.ensuring(
                    Ref.update(pendingApprovalsRef, (current) => {
                      const next = new Map(current);
                      next.delete(String(requestId));
                      return next;
                    }),
                  ),
                );
                const decision: ProviderApprovalDecision =
                  resolved.requestId === requestId ? resolved.decision : "decline";
                const resolvedAt = yield* nowUtc();
                yield* emitEvent({
                  type: "runtime_request.updated",
                  driver: OPENAI_DRIVER_KIND,
                  threadId: input.threadId,
                  runtimeRequest: {
                    ...runtimeRequest,
                    status: decision === "cancel" ? "cancelled" : "resolved",
                    resolvedAt,
                    decision,
                  },
                });
                yield* emitEvent({
                  type: "turn_item.updated",
                  driver: OPENAI_DRIVER_KIND,
                  turnItem: {
                    ...turnItem,
                    status:
                      decision === "decline" || decision === "cancel" ? "cancelled" : "completed",
                    completedAt: resolvedAt,
                    updatedAt: resolvedAt,
                  },
                });
                yield* emitEvent({
                  type: "node.updated",
                  driver: OPENAI_DRIVER_KIND,
                  node: {
                    ...node,
                    status:
                      decision === "decline" || decision === "cancel" ? "cancelled" : "completed",
                    completedAt: resolvedAt,
                  },
                });
                return decision;
              },
            );

            const recordStepUsage = Effect.fn("OpenAIAdapterV2.recordStepUsage")(function* (
              stepUsage: OpenAIUsageTokens | null,
              settled: boolean,
              rateSnapshot: Parameters<typeof calculateOpenAIUsageCost>[0],
            ): Effect.fn.Return<void> {
              const updatedAt = DateTime.formatIso(yield* nowUtc());
              if (settled && stepUsage !== null) {
                settledStepCount += 1;
                cumulativeInputTokens += stepUsage.inputTokens;
                cumulativeOutputTokens += stepUsage.outputTokens;
                cumulativeCachedInputTokens += stepUsage.cachedInputTokens;
                cumulativeCacheWriteTokens += stepUsage.cacheWriteTokens;
                cumulativeReasoningTokens += stepUsage.reasoningTokens;
                const stepCost = calculateOpenAIUsageCost(rateSnapshot, stepUsage);
                cumulativeCostMicroUsd += stepCost.totalMicroUsd;

                // Output tokens already include reasoningTokens; never add reasoningTokens twice.
                const latestUsed = stepUsage.inputTokens + stepUsage.outputTokens;
                latestContextUsage = {
                  usedTokens: NonNegativeInt.make(latestUsed),
                  maxTokens: NonNegativeInt.make(profile.contextWindowTokens),
                  inputTokens: NonNegativeInt.make(stepUsage.inputTokens),
                  cachedInputTokens: NonNegativeInt.make(stepUsage.cachedInputTokens),
                  outputTokens: NonNegativeInt.make(stepUsage.outputTokens),
                  reasoningOutputTokens: NonNegativeInt.make(stepUsage.reasoningTokens),
                  updatedAt,
                };
                const threadSnapshot: ThreadTokenUsageSnapshot = {
                  usedTokens: NonNegativeInt.make(latestUsed),
                  totalProcessedTokens: NonNegativeInt.make(
                    cumulativeInputTokens + cumulativeOutputTokens,
                  ),
                  maxTokens: PositiveInt.make(profile.contextWindowTokens),
                  inputTokens: NonNegativeInt.make(cumulativeInputTokens),
                  cachedInputTokens: NonNegativeInt.make(cumulativeCachedInputTokens),
                  outputTokens: NonNegativeInt.make(cumulativeOutputTokens),
                  reasoningOutputTokens: NonNegativeInt.make(cumulativeReasoningTokens),
                  lastUsedTokens: NonNegativeInt.make(latestUsed),
                  lastInputTokens: NonNegativeInt.make(stepUsage.inputTokens),
                  lastCachedInputTokens: NonNegativeInt.make(stepUsage.cachedInputTokens),
                  lastOutputTokens: NonNegativeInt.make(stepUsage.outputTokens),
                  lastReasoningOutputTokens: NonNegativeInt.make(stepUsage.reasoningTokens),
                  toolUses: NonNegativeInt.make(totalToolUses),
                  cost: {
                    amount: microUsdToUsd(cumulativeCostMicroUsd),
                    currency: TrimmedNonEmptyString.make("USD"),
                  },
                };
                activeThreadState = {
                  ...activeThreadState,
                  contextUsage: threadSnapshot,
                  updatedAt: yield* nowUtc(),
                };
              } else {
                unsettledStepCount += 1;
              }
            });

            const executeModelStep = (
              logicalStep: number,
              tools: ReadonlyArray<FunctionTool>,
              instructions: string,
            ) =>
              Effect.scoped(
                context.auth.withAccess(
                  Effect.gen(function* () {
                    const { apiKey, target } = yield* context.auth.requireVerifiedCredential;
                    const client = yield* createOpenAIClient({ apiKey, target }).pipe(
                      Effect.provideService(OpenAISdkTestTransport, sdkTransport),
                    );
                    const requestId = makeOpenAIRequestId({
                      threadId: input.threadId,
                      runAttemptId: input.attemptId,
                      logicalStep,
                    });

                    const baseParams: ResponseCreateParamsBase = {
                      model: profile.id,
                      instructions,
                      input: conversationInput,
                      store: false,
                      ...(tools.length > 0 ? { tools: [...tools] } : {}),
                      reasoning:
                        reasoningEffort === "none"
                          ? { effort: "none" }
                          : { effort: reasoningEffort, summary: "auto" },
                      ...(reasoningEffort !== "none"
                        ? { include: ["reasoning.encrypted_content"] }
                        : {}),
                    };

                    return yield* withGatedOpenAIGeneration({
                      client,
                      accounting,
                      requestId,
                      instanceId: context.instanceId,
                      params: baseParams,
                      attribution: {
                        ecProjectId: input.appThread.projectId,
                        threadId: input.threadId,
                        agentId: input.rootNodeId,
                        ...(input.appThread.lineage.parentThreadId
                          ? { parentThreadId: input.appThread.lineage.parentThreadId }
                          : {}),
                        runAttemptId: input.attemptId,
                        logicalStep,
                        ...(target.organizationId
                          ? { openaiOrganizationId: target.organizationId }
                          : {}),
                        ...(target.projectId ? { openaiProjectId: target.projectId } : {}),
                      },
                      dispatch: Effect.fn("OpenAIAdapterV2.dispatchStream")(
                        function* (enforcedParams) {
                          const stepNativePrefix = `${input.attemptId}:step:${logicalStep}`;
                          const assistantNativeId = `${stepNativePrefix}:assistant`;
                          const reasoningNativeId = `${stepNativePrefix}:reasoning`;
                          const assistantMessageId = IdAllocator.derive.messageFromProviderItem({
                            driver: OPENAI_DRIVER_KIND,
                            nativeItemId: assistantNativeId,
                          });
                          const assistantItemId = IdAllocator.derive.turnItemFromProviderItem({
                            driver: OPENAI_DRIVER_KIND,
                            nativeItemId: assistantNativeId,
                          });
                          const reasoningItemId = IdAllocator.derive.turnItemFromProviderItem({
                            driver: OPENAI_DRIVER_KIND,
                            nativeItemId: reasoningNativeId,
                          });

                          let assistantOrdinal: typeof NonNegativeInt.Type | undefined;
                          let reasoningOrdinal: typeof NonNegativeInt.Type | undefined;
                          let assistantCreatedAt: DateTime.Utc | undefined;
                          let reasoningCreatedAt: DateTime.Utc | undefined;
                          let assistantText = "";
                          let refusalText = "";
                          let reasoningText = "";
                          let pendingAssistantChars = 0;
                          let pendingReasoningChars = 0;
                          let lastAssistantFlushMs = 0;
                          let lastReasoningFlushMs = 0;

                          // Untraced: called on every coalesced stream flush inside the active dispatch span.
                          const flushAssistant = Effect.fnUntraced(function* (streaming: boolean) {
                            if (assistantText.length === 0 && refusalText.length === 0) return;
                            const combinedText =
                              assistantText.length > 0 ? assistantText : refusalText;
                            const now = yield* nowUtc();
                            assistantCreatedAt ??= now;
                            assistantOrdinal ??= allocateOrdinal();
                            pendingAssistantChars = 0;
                            lastAssistantFlushMs = DateTime.toEpochMillis(now);

                            const message: OrchestrationV2ConversationMessage = {
                              id: assistantMessageId,
                              threadId: input.threadId,
                              runId: input.runId,
                              nodeId: input.rootNodeId,
                              role: "assistant",
                              createdBy: "agent",
                              creationSource: "provider",
                              text: combinedText,
                              attachments: [],
                              streaming,
                              createdAt: assistantCreatedAt,
                              updatedAt: now,
                            };
                            yield* emitEvent({
                              type: "message.updated",
                              driver: OPENAI_DRIVER_KIND,
                              message,
                            });
                            yield* emitEvent({
                              type: "turn_item.updated",
                              driver: OPENAI_DRIVER_KIND,
                              turnItem: {
                                id: assistantItemId,
                                threadId: input.threadId,
                                runId: input.runId,
                                nodeId: input.rootNodeId,
                                providerThreadId: input.providerThread.id,
                                providerTurnId,
                                nativeItemRef: {
                                  driver: OPENAI_DRIVER_KIND,
                                  nativeId: TrimmedNonEmptyString.make(assistantNativeId),
                                  strength: "strong",
                                },
                                parentItemId: null,
                                ordinal: assistantOrdinal,
                                status: streaming ? "running" : "completed",
                                title: null,
                                startedAt: assistantCreatedAt,
                                completedAt: streaming ? null : now,
                                updatedAt: now,
                                type: "assistant_message",
                                messageId: assistantMessageId,
                                text: combinedText,
                                streaming,
                              },
                            });
                          });

                          // Untraced: called on every coalesced reasoning flush inside the active dispatch span.
                          const flushReasoning = Effect.fnUntraced(function* (streaming: boolean) {
                            if (reasoningText.length === 0) return;
                            const now = yield* nowUtc();
                            reasoningCreatedAt ??= now;
                            reasoningOrdinal ??= allocateOrdinal();
                            pendingReasoningChars = 0;
                            lastReasoningFlushMs = DateTime.toEpochMillis(now);

                            yield* emitEvent({
                              type: "turn_item.updated",
                              driver: OPENAI_DRIVER_KIND,
                              turnItem: {
                                id: reasoningItemId,
                                threadId: input.threadId,
                                runId: input.runId,
                                nodeId: input.rootNodeId,
                                providerThreadId: input.providerThread.id,
                                providerTurnId,
                                nativeItemRef: {
                                  driver: OPENAI_DRIVER_KIND,
                                  nativeId: TrimmedNonEmptyString.make(reasoningNativeId),
                                  strength: "strong",
                                },
                                parentItemId: null,
                                ordinal: reasoningOrdinal,
                                status: streaming ? "running" : "completed",
                                title: null,
                                startedAt: reasoningCreatedAt,
                                completedAt: streaming ? null : now,
                                updatedAt: now,
                                type: "reasoning",
                                text: reasoningText,
                                streaming,
                              },
                            });
                          });

                          let responseId: string | null = null;
                          let finalResponse: OpenAIResponse | null = null;
                          let completed = false;
                          let incomplete = false;
                          let incompleteReason: string | null = null;
                          let failedError: OpenAISdkError | null = null;
                          const completedCalls: Array<ResponseFunctionToolCall> = [];

                          const stream = yield* Effect.tryPromise({
                            try: (signal) =>
                              client.responses.create(
                                {
                                  ...enforcedParams,
                                  stream: true,
                                  store: false,
                                },
                                { signal },
                              ),
                            catch: classifyOpenAISdkError,
                          });

                          // Untraced: hot per-SSE-event handler inside the active dispatchStream span.
                          const processEvent = Effect.fnUntraced(function* (
                            event: ResponseStreamEvent,
                          ) {
                            switch (event.type) {
                              case "response.created":
                              case "response.in_progress": {
                                if (typeof event.response.id === "string") {
                                  responseId = event.response.id;
                                }
                                return;
                              }
                              case "response.output_text.delta": {
                                assistantText += event.delta;
                                pendingAssistantChars += event.delta.length;
                                const nowMsInner = yield* Clock.currentTimeMillis;
                                if (
                                  pendingAssistantChars >= STREAM_DELTA_COALESCE_CHARS ||
                                  nowMsInner - lastAssistantFlushMs >= STREAM_DELTA_COALESCE_MS ||
                                  event.delta.includes("\n")
                                ) {
                                  yield* flushAssistant(true);
                                }
                                return;
                              }
                              case "response.output_text.done": {
                                if (assistantText.length === 0 && event.text.length > 0) {
                                  assistantText = event.text;
                                }
                                yield* flushAssistant(false);
                                return;
                              }
                              case "response.refusal.delta": {
                                refusalText += event.delta;
                                pendingAssistantChars += event.delta.length;
                                const nowMsInner = yield* Clock.currentTimeMillis;
                                if (
                                  pendingAssistantChars >= STREAM_DELTA_COALESCE_CHARS ||
                                  nowMsInner - lastAssistantFlushMs >= STREAM_DELTA_COALESCE_MS
                                ) {
                                  yield* flushAssistant(true);
                                }
                                return;
                              }
                              case "response.refusal.done": {
                                if (refusalText.length === 0 && event.refusal.length > 0) {
                                  refusalText = event.refusal;
                                }
                                yield* flushAssistant(false);
                                return;
                              }
                              case "response.reasoning_summary_text.delta": {
                                reasoningText += event.delta;
                                pendingReasoningChars += event.delta.length;
                                const nowMsInner = yield* Clock.currentTimeMillis;
                                if (
                                  pendingReasoningChars >= STREAM_DELTA_COALESCE_CHARS ||
                                  nowMsInner - lastReasoningFlushMs >= STREAM_DELTA_COALESCE_MS ||
                                  event.delta.includes("\n")
                                ) {
                                  yield* flushReasoning(true);
                                }
                                return;
                              }
                              case "response.reasoning_summary_text.done": {
                                if (reasoningText.length === 0 && event.text.length > 0) {
                                  reasoningText = event.text;
                                }
                                yield* flushReasoning(false);
                                return;
                              }
                              case "response.completed": {
                                completed = true;
                                finalResponse = event.response;
                                if (typeof event.response.id === "string") {
                                  responseId = event.response.id;
                                }
                                for (const outItem of event.response.output ?? []) {
                                  if (outItem.type === "function_call") {
                                    completedCalls.push(outItem);
                                  }
                                }
                                yield* flushReasoning(false);
                                yield* flushAssistant(false);
                                return;
                              }
                              case "response.incomplete": {
                                incomplete = true;
                                finalResponse = event.response;
                                if (typeof event.response.id === "string") {
                                  responseId = event.response.id;
                                }
                                incompleteReason =
                                  event.response.incomplete_details?.reason ?? "incomplete";
                                yield* flushReasoning(false);
                                yield* flushAssistant(false);
                                return;
                              }
                              case "response.failed": {
                                finalResponse = event.response;
                                if (typeof event.response.id === "string") {
                                  responseId = event.response.id;
                                }
                                failedError = classifyOpenAIStreamFailureCode(
                                  event.response.error?.code,
                                );
                                yield* flushReasoning(false);
                                yield* flushAssistant(false);
                                return;
                              }
                              case "error": {
                                failedError = classifyOpenAIStreamFailureCode(event.code);
                                yield* flushReasoning(false);
                                yield* flushAssistant(false);
                                return;
                              }
                              default:
                                return;
                            }
                          });

                          // Register stream abort hook so interruptTurn immediately unblocks parked async reads.
                          const abortStream = () => {
                            stream.controller?.abort();
                          };
                          yield* Ref.set(activeState.cancelInFlightRef, abortStream);
                          if (yield* Ref.get(activeState.interruptRequested)) {
                            abortStream();
                          }

                          // Drive the async iterator inside Effect so events emit live as SSE arrives.
                          yield* Stream.fromAsyncIterable(stream, classifyOpenAISdkError).pipe(
                            Stream.runForEach(processEvent),
                            Effect.ensuring(
                              Ref.update(activeState.cancelInFlightRef, (current) =>
                                current === abortStream ? undefined : current,
                              ).pipe(Effect.andThen(Effect.sync(abortStream))),
                            ),
                          );

                          const resolvedFinal = finalResponse as OpenAIResponse | null;
                          const stepResult: StreamedStepResult = {
                            responseId,
                            response: resolvedFinal,
                            assistantText,
                            refusalText,
                            reasoningText,
                            completed,
                            incomplete: incomplete || !completed,
                            incompleteReason,
                            failedError,
                            // Never expose function calls unless the response stream completed cleanly.
                            functionCalls:
                              completed && !incomplete && failedError === null
                                ? completedCalls
                                : [],
                          };
                          return {
                            value: stepResult,
                            responseId,
                            usage: resolvedFinal?.usage ?? null,
                            incomplete: stepResult.incomplete,
                          };
                        },
                      ),
                    });
                  }),
                ),
              );

            for (let logicalStep = 0; logicalStep <= maxToolRounds; logicalStep += 1) {
              if (yield* Ref.get(activeState.interruptRequested)) {
                yield* emitTerminalOnce({ status: "interrupted", reason: "Turn interrupted." });
                return;
              }

              const liveContext = yield* buildPolicyContext();
              if (liveContext.deleted) {
                return yield* new OpenAIProviderHostError({
                  code: "thread_not_found",
                  detail: "Thread is no longer active.",
                });
              }
              const authorizedTools = buildAuthorizedOpenAIFunctionTools({
                mcpCatalog,
                policy: liveContext.policy,
              });
              const cred = Option.getOrUndefined(mcpCredential);
              const instructions = buildSystemInstructions(
                input,
                mcpAvailable,
                cred?.capabilities?.has("device") ?? false,
                unresolvedInterruptedCalls,
              );

              const gated = yield* executeModelStep(logicalStep, authorizedTools, instructions);
              yield* recordStepUsage(gated.usage, gated.settled, gated.reservation.rateSnapshot);

              const step = gated.result;
              if (yield* Ref.get(activeState.interruptRequested)) {
                yield* emitTerminalOnce({ status: "interrupted", reason: "Turn interrupted." });
                return;
              }

              if (step.failedError !== null) {
                return yield* step.failedError;
              }

              if (!step.completed || step.incomplete) {
                return yield* new OpenAISdkError({
                  kind: "upstream_error",
                  code: step.incompleteReason ?? "incomplete_response",
                  detail: `OpenAI API response ended before completion (${step.incompleteReason ?? "incomplete"}).`,
                });
              }

              const extracted = extractOpenAIReplayableOutputItems(step.response?.output ?? []);

              if (step.functionCalls.length === 0) {
                const stepDoneMs = yield* Clock.currentTimeMillis;
                const committedEntries = selectCommittedStepReplayEntries({
                  orderedItems: extracted.orderedItems,
                  settledCallOutputs: new Map(),
                  providerTurnId,
                  runOrdinal: Number(runOrdinal),
                  startItemIndex: historyItemIndex,
                  createdAtMs: stepDoneMs,
                });
                if (committedEntries.length > 0) {
                  historyItemIndex += committedEntries.length;
                  for (const entry of committedEntries) {
                    conversationInput.push(entry.payload);
                  }
                  yield* fallbackHistoryStore.append({
                    scope: historyScope,
                    entries: committedEntries,
                  });
                }
                yield* emitTerminalOnce({ status: "completed" });
                return;
              }

              if (logicalStep >= maxToolRounds) {
                return yield* new OpenAIGateError({
                  code: "invalid_request",
                  detail: `OpenAI API turn exceeded the maximum tool continuation limit (${maxToolRounds}).`,
                });
              }

              let nextUncommittedOrderIdx = 0;

              const commitLeadingNonOrphanMessages = (
                items: ReadonlyArray<OpenAIExtractedOutputItem>,
              ) =>
                Effect.uninterruptible(
                  Effect.gen(function* () {
                    let lastMsgIdx = -1;
                    for (let i = items.length - 1; i >= 0; i -= 1) {
                      if (items[i]!.itemKind === "assistant_message") {
                        lastMsgIdx = i;
                        break;
                      }
                    }
                    if (lastMsgIdx < 0) {
                      return items;
                    }
                    const prefixToCommit = items.slice(0, lastMsgIdx + 1);
                    const commitMs = yield* Clock.currentTimeMillis;
                    const entries = selectCommittedStepReplayEntries({
                      orderedItems: prefixToCommit,
                      settledCallOutputs: new Map(),
                      providerTurnId,
                      runOrdinal: Number(runOrdinal),
                      startItemIndex: historyItemIndex,
                      createdAtMs: commitMs,
                    });
                    if (entries.length > 0) {
                      historyItemIndex += entries.length;
                      for (const entry of entries) {
                        conversationInput.push(entry.payload);
                      }
                      yield* fallbackHistoryStore.append({
                        scope: historyScope,
                        entries,
                      });
                    }
                    return items.slice(lastMsgIdx + 1);
                  }),
                );

              const commitCallSegment = (segmentInput: {
                readonly leadingItems: ReadonlyArray<OpenAIExtractedOutputItem>;
                readonly callItem: Extract<
                  OpenAIExtractedOutputItem,
                  { readonly itemKind: "function_call" }
                >;
                readonly outputText: string;
                readonly hasPendingJournal: boolean;
              }) =>
                Effect.uninterruptible(
                  Effect.gen(function* () {
                    const commitMs = yield* Clock.currentTimeMillis;
                    const entries: Array<OpenAIHistoryEntry> = [];
                    for (const item of segmentInput.leadingItems) {
                      if (item.itemKind === "function_call") continue;
                      entries.push({
                        providerTurnId,
                        runOrdinal: Number(runOrdinal),
                        itemIndex: historyItemIndex++,
                        itemKind: item.itemKind,
                        callId: null,
                        status: "committed",
                        payload: item.payload,
                        createdAtMs: commitMs,
                      });
                    }
                    entries.push({
                      providerTurnId,
                      runOrdinal: Number(runOrdinal),
                      itemIndex: historyItemIndex++,
                      itemKind: "function_call",
                      callId: segmentInput.callItem.callId,
                      status: "committed",
                      payload: segmentInput.callItem.payload,
                      createdAtMs: commitMs,
                    });
                    entries.push({
                      providerTurnId,
                      runOrdinal: Number(runOrdinal),
                      itemIndex: historyItemIndex++,
                      itemKind: "function_call_output",
                      callId: segmentInput.callItem.callId,
                      status: "committed",
                      payload: makeFunctionCallOutputHistoryPayload(
                        segmentInput.callItem.callId,
                        segmentInput.outputText,
                      ),
                      createdAtMs: commitMs,
                    });

                    if (segmentInput.hasPendingJournal) {
                      const settled = yield* fallbackHistoryStore.settlePendingCall({
                        scope: historyScope,
                        callId: segmentInput.callItem.callId,
                        committedEntries: entries,
                      });
                      if (!settled) {
                        return yield* new OpenAIHistoryError({
                          operation: "settlePendingCall",
                          detail: `Pending tool call "${segmentInput.callItem.callId}" could not be settled in OpenAI history storage; stopping turn before further tool execution or continuation.`,
                        });
                      }
                    } else {
                      yield* fallbackHistoryStore.append({
                        scope: historyScope,
                        entries,
                      });
                    }
                    for (const entry of entries) {
                      conversationInput.push(entry.payload);
                    }
                    return true;
                  }),
                );

              // Execute only fully assembled tool calls from the completed stream.
              const shouldStopTurn = yield* Effect.gen(function* () {
                for (const call of step.functionCalls) {
                  let callOrderIdx = -1;
                  for (
                    let idx = nextUncommittedOrderIdx;
                    idx < extracted.orderedItems.length;
                    idx += 1
                  ) {
                    const candidate = extracted.orderedItems[idx]!;
                    if (
                      candidate.itemKind === "function_call" &&
                      candidate.callId === call.call_id
                    ) {
                      callOrderIdx = idx;
                      break;
                    }
                  }
                  const rawLeadingItems =
                    callOrderIdx >= 0
                      ? extracted.orderedItems.slice(nextUncommittedOrderIdx, callOrderIdx)
                      : [];
                  const callItem: Extract<
                    OpenAIExtractedOutputItem,
                    { readonly itemKind: "function_call" }
                  > =
                    callOrderIdx >= 0
                      ? (extracted.orderedItems[callOrderIdx] as Extract<
                          OpenAIExtractedOutputItem,
                          { readonly itemKind: "function_call" }
                        >)
                      : {
                          itemKind: "function_call",
                          callId: call.call_id,
                          call,
                          payload: makeFunctionCallHistoryPayload(call),
                        };

                  if (yield* Ref.get(activeState.interruptRequested)) {
                    yield* commitLeadingNonOrphanMessages(rawLeadingItems);
                    yield* emitTerminalOnce({ status: "interrupted", reason: "Turn interrupted." });
                    return true;
                  }

                  const parsedArgs = parseToolArgumentsJson(call.arguments);
                  const toolStartedAt = yield* nowUtc();
                  const toolNativeId = `${input.attemptId}:step:${logicalStep}:tool:${call.call_id}`;
                  const toolItemId = IdAllocator.derive.turnItemFromProviderItem({
                    driver: OPENAI_DRIVER_KIND,
                    nativeItemId: toolNativeId,
                  });
                  const toolOrdinal = allocateOrdinal();
                  const isLocalCommand = call.name === OPENAI_LOCAL_RUN_COMMAND_TOOL;

                  const emitToolRow = Effect.fn("OpenAIAdapterV2.emitToolRow")(function* (
                    status: "running" | "completed" | "failed" | "cancelled",
                    outputText?: string,
                    exitCode?: number | null,
                  ): Effect.fn.Return<void> {
                    const updatedAt = yield* nowUtc();
                    const completedAt = status === "running" ? null : updatedAt;
                    const nativeItemRef = {
                      driver: OPENAI_DRIVER_KIND,
                      nativeId: TrimmedNonEmptyString.make(toolNativeId),
                      strength: "strong" as const,
                    };
                    if (isLocalCommand) {
                      yield* emitEvent({
                        type: "turn_item.updated",
                        driver: OPENAI_DRIVER_KIND,
                        turnItem: {
                          id: toolItemId,
                          threadId: input.threadId,
                          runId: input.runId,
                          nodeId: input.rootNodeId,
                          providerThreadId: input.providerThread.id,
                          providerTurnId,
                          nativeItemRef,
                          parentItemId: null,
                          ordinal: toolOrdinal,
                          status,
                          title: call.name,
                          startedAt: toolStartedAt,
                          completedAt,
                          updatedAt,
                          type: "command_execution",
                          input: call.arguments,
                          ...(outputText !== undefined ? { output: outputText } : {}),
                          ...(exitCode !== undefined && exitCode !== null
                            ? { exitCode, outputIndicatesFailure: exitCode !== 0 }
                            : {}),
                        },
                      });
                    } else {
                      yield* emitEvent({
                        type: "turn_item.updated",
                        driver: OPENAI_DRIVER_KIND,
                        turnItem: {
                          id: toolItemId,
                          threadId: input.threadId,
                          runId: input.runId,
                          nodeId: input.rootNodeId,
                          providerThreadId: input.providerThread.id,
                          providerTurnId,
                          nativeItemRef,
                          parentItemId: null,
                          ordinal: toolOrdinal,
                          status,
                          title: call.name,
                          startedAt: toolStartedAt,
                          completedAt,
                          updatedAt,
                          type: "dynamic_tool",
                          toolName: TrimmedNonEmptyString.make(call.name),
                          input: parsedArgs.ok ? parsedArgs.args : call.arguments,
                          ...(outputText !== undefined ? { output: outputText } : {}),
                        },
                      });
                    }
                  });

                  let toolOutputText = "";
                  let toolFailed = false;
                  let toolExecuted = false;
                  let authorizedReconciledCallId: string | undefined;
                  let pendingJournaled = false;
                  let leadingItemsForCall: ReadonlyArray<OpenAIExtractedOutputItem> =
                    rawLeadingItems;

                  if (!parsedArgs.ok) {
                    toolOutputText = `Tool call rejected: ${parsedArgs.error}`;
                    toolFailed = true;
                    yield* emitToolRow("failed", toolOutputText);
                  } else {
                    const validatedRunCommand = isLocalCommand
                      ? validateRunCommandArgs(parsedArgs.args)
                      : undefined;
                    if (validatedRunCommand !== undefined && !validatedRunCommand.ok) {
                      toolOutputText = `Tool call rejected: ${validatedRunCommand.error}`;
                      toolFailed = true;
                      yield* emitToolRow("failed", toolOutputText);
                    } else {
                      // Snapshot immutable execution arguments once so presentation, revalidation,
                      // and actual invocation operate on identical data.
                      const approvedMcpArgs = cloneCanonicalToolArguments(parsedArgs.canonicalJson);
                      const approvedRunCommand =
                        validatedRunCommand?.ok === true
                          ? cloneValidatedRunCommand(validatedRunCommand.value)
                          : undefined;

                      const credentialBeforeApproval = Option.getOrUndefined(mcpCredential);
                      const preLive = yield* buildPolicyContext();
                      const rawPreDecision = preLive.deleted
                        ? ({
                            decision: "deny",
                            category: "unknown_or_mutating",
                            reason: "Thread is no longer active.",
                          } as const)
                        : authorizeOpenAIToolExecution({
                            toolName: call.name,
                            args: approvedMcpArgs,
                            mcpCatalog,
                            policy: preLive.policy,
                          });
                      const preRecovery = resolveRecoveryReconciliation(
                        call.name,
                        approvedMcpArgs,
                        parsedArgs.canonicalJson,
                        unresolvedInterruptedCalls,
                        credentialBeforeApproval?.authorizationHeader,
                      );
                      const preDecision = applyRecoveryApprovalGate(
                        call.name,
                        rawPreDecision,
                        preRecovery,
                      );

                      if (preDecision.decision === "deny") {
                        toolOutputText = `Tool call denied by server policy: ${preDecision.reason}`;
                        toolFailed = true;
                        yield* emitToolRow("cancelled", toolOutputText);
                      } else {
                        let explicitOneShotConsent = false;
                        let approved = true;

                        if (preDecision.decision === "require_approval") {
                          const decision = yield* requestToolApproval({
                            toolName: call.name,
                            callId: call.call_id,
                            args: approvedMcpArgs,
                            canonicalArgsJson: parsedArgs.canonicalJson,
                            reconciledCallId: preRecovery.reconciledCall?.callId,
                            requestKind: preDecision.requestKind,
                            oneShotOnly: preDecision.oneShotOnly,
                            reason: preDecision.reason,
                            workspaceRoot: preLive.workspaceRoot,
                            validatedRunCommand: approvedRunCommand,
                          });
                          if (decision === "decline" || decision === "cancel") {
                            approved = false;
                            toolOutputText = `Tool call "${call.name}" was ${decision === "cancel" ? "cancelled" : "declined"} by the user.`;
                            toolFailed = true;
                            yield* emitToolRow("cancelled", toolOutputText);
                            if (
                              decision === "cancel" &&
                              (yield* Ref.get(activeState.interruptRequested))
                            ) {
                              yield* commitLeadingNonOrphanMessages(rawLeadingItems);
                              yield* emitTerminalOnce({
                                status: "interrupted",
                                reason: "Turn interrupted.",
                              });
                              return true;
                            }
                          } else {
                            explicitOneShotConsent = true;
                            if (
                              !preDecision.oneShotOnly &&
                              preDecision.requestKind === "file-change" &&
                              (decision === "acceptForSession" || decision === "acceptAlways")
                            ) {
                              yield* Ref.set(sessionApprovedFileEditsRef, true);
                            }
                          }
                        }

                        if (approved) {
                          // Revalidate live session, full MCP credential, and live policy AFTER approval before effect.
                          const liveActive = yield* Ref.get(activeTurnRef);
                          if (
                            liveActive === undefined ||
                            liveActive.runId !== input.runId ||
                            liveActive.attemptId !== input.attemptId ||
                            (yield* Ref.get(activeState.interruptRequested))
                          ) {
                            yield* commitLeadingNonOrphanMessages(rawLeadingItems);
                            yield* emitTerminalOnce({
                              status: "interrupted",
                              reason: "Turn interrupted.",
                            });
                            return true;
                          }

                          if (mcpAvailable) {
                            const freshCredResult = yield* mcpClient
                              .getCredential()
                              .pipe(Effect.result);
                            if (freshCredResult._tag === "Failure") {
                              toolOutputText =
                                "Tool call aborted: EC MCP credential is no longer valid after approval.";
                              toolFailed = true;
                              yield* emitToolRow("cancelled", toolOutputText);
                              approved = false;
                            } else if (
                              credentialBeforeApproval !== undefined &&
                              !mcpCredentialsMatch(
                                credentialBeforeApproval,
                                freshCredResult.success,
                              )
                            ) {
                              toolOutputText =
                                "Tool call aborted: EC MCP credential identity changed after approval.";
                              toolFailed = true;
                              yield* emitToolRow("cancelled", toolOutputText);
                              approved = false;
                            } else {
                              mcpCredential = Option.some(freshCredResult.success);
                            }
                          }

                          let postRecovery: OpenAIRecoveryReconciliation | undefined;
                          if (approved) {
                            const postLive = yield* buildPolicyContext();
                            const rawPostDecision = postLive.deleted
                              ? ({
                                  decision: "deny",
                                  category: "unknown_or_mutating",
                                  reason: "Thread is no longer active.",
                                } as const)
                              : authorizeOpenAIToolExecution({
                                  toolName: call.name,
                                  args: approvedMcpArgs,
                                  mcpCatalog,
                                  policy: postLive.policy,
                                });
                            postRecovery = resolveRecoveryReconciliation(
                              call.name,
                              approvedMcpArgs,
                              parsedArgs.canonicalJson,
                              unresolvedInterruptedCalls,
                              Option.getOrUndefined(mcpCredential)?.authorizationHeader,
                            );
                            const postDecision = applyRecoveryApprovalGate(
                              call.name,
                              rawPostDecision,
                              postRecovery,
                            );
                            if (postDecision.decision === "deny") {
                              toolOutputText = `Tool call denied after revalidation: ${postDecision.reason}`;
                              toolFailed = true;
                              yield* emitToolRow("cancelled", toolOutputText);
                              approved = false;
                            } else if (
                              postDecision.decision === "require_approval" &&
                              !explicitOneShotConsent
                            ) {
                              toolOutputText = `Tool call denied after revalidation: policy tightened and now requires explicit approval (${postDecision.reason}).`;
                              toolFailed = true;
                              yield* emitToolRow("cancelled", toolOutputText);
                              approved = false;
                            }
                          }

                          if (approved) {
                            totalToolUses += 1;
                            const isEffectful = isEffectfulOpenAITool(call.name, approvedMcpArgs);
                            if (
                              isEffectful &&
                              explicitOneShotConsent &&
                              preRecovery.reconciledCall !== undefined &&
                              postRecovery?.reconciledCall !== undefined &&
                              preRecovery.reconciledCall.callId ===
                                postRecovery.reconciledCall.callId &&
                              postRecovery.reconciledCall.name === call.name &&
                              postRecovery.reconciledCall.canonicalArguments ===
                                parsedArgs.canonicalJson
                            ) {
                              authorizedReconciledCallId = preRecovery.reconciledCall.callId;
                            }
                            const liveCred = Option.getOrUndefined(mcpCredential);

                            if (
                              isLocalCommand &&
                              (!commandHost || !liveCred || !approvedRunCommand)
                            ) {
                              toolOutputText = "Local command host is unavailable.";
                              toolFailed = true;
                              yield* emitToolRow("failed", toolOutputText);
                            } else {
                              // Persist any non-orphan leading assistant messages and durably journal
                              // effectful calls BEFORE dispatch so crash/timeout/interrupt recovery
                              // never loses prior completed pairs or leaves orphan reasoning.
                              if (isEffectful) {
                                leadingItemsForCall =
                                  yield* commitLeadingNonOrphanMessages(rawLeadingItems);
                                const journalMs = yield* Clock.currentTimeMillis;
                                yield* fallbackHistoryStore.append({
                                  scope: historyScope,
                                  entries: [
                                    {
                                      providerTurnId,
                                      runOrdinal: Number(runOrdinal),
                                      itemIndex: historyItemIndex,
                                      itemKind: "function_call",
                                      callId: call.call_id,
                                      status: "interrupted",
                                      payload: makeSanitizedPendingFunctionCallPayload(
                                        { ...call, arguments: parsedArgs.canonicalJson },
                                        liveCred?.authorizationHeader,
                                      ),
                                      createdAtMs: journalMs,
                                    },
                                  ],
                                });
                                pendingJournaled = true;
                              }

                              yield* emitToolRow("running");

                              if (isLocalCommand) {
                                const cmdOutcome = yield* commandHost!
                                  .run(
                                    {
                                      threadId: input.threadId,
                                      instanceId: context.instanceId,
                                      runId: input.runId,
                                      attemptId: input.attemptId,
                                      mcpAuthorizationHeader: liveCred!.authorizationHeader,
                                      mcpProviderSessionId: liveCred!.providerSessionId,
                                      explicitOneShotConsent,
                                      command: approvedRunCommand!.command,
                                      args: approvedRunCommand!.args,
                                      cwd: approvedRunCommand!.cwd,
                                      timeoutMs: approvedRunCommand!.timeoutMs,
                                      maxOutputBytes: OPENAI_COMMAND_DEFAULT_MAX_OUTPUT_BYTES,
                                    },
                                    (chunk) => {
                                      if (isSessionStoppingOrClosed) return;
                                      Queue.offerUnsafe(eventQueue, {
                                        type: "command_output.delta",
                                        driver: OPENAI_DRIVER_KIND,
                                        threadId: input.threadId,
                                        itemId: toolItemId,
                                        chunk,
                                      });
                                    },
                                  )
                                  .pipe(
                                    Effect.onInterrupt(() =>
                                      emitToolRow(
                                        "cancelled",
                                        `Tool call "${call.name}" was interrupted while in flight; its outcome is unknown.`,
                                      ).pipe(Effect.ignore),
                                    ),
                                    Effect.result,
                                  );

                                if (cmdOutcome._tag === "Failure") {
                                  const uncertain = cmdOutcome.failure.code === "aborted";
                                  if (isEffectful && uncertain) {
                                    const wasInterrupted = yield* Ref.get(
                                      activeState.interruptRequested,
                                    );
                                    const uncertainDetail = wasInterrupted
                                      ? `Tool call "${call.name}" was cancelled while in flight; its outcome is unknown and it was not retried.`
                                      : `Tool call "${call.name}" ended with an unknown outcome (${redactErrorText(cmdOutcome.failure.detail)}); side effects may have occurred and it was not retried automatically.`;
                                    yield* emitToolRow(
                                      wasInterrupted ? "cancelled" : "failed",
                                      uncertainDetail,
                                    );
                                    if (wasInterrupted) {
                                      yield* emitTerminalOnce({
                                        status: "interrupted",
                                        reason: "Turn interrupted.",
                                      });
                                      return true;
                                    }
                                    return yield* cmdOutcome.failure;
                                  }
                                  toolOutputText = `Command denied or failed: ${redactErrorText(cmdOutcome.failure.detail)}`;
                                  toolFailed = true;
                                  yield* emitToolRow("failed", toolOutputText);
                                } else {
                                  const res = cmdOutcome.success;
                                  const output = [
                                    `exitCode=${res.exitCode ?? "null"}`,
                                    res.timedOut ? "[timed out]" : "",
                                    res.stderr.length > 0 ? `[stderr]\n${res.stderr}` : "",
                                    res.stdout.length > 0 ? `[stdout]\n${res.stdout}` : "",
                                  ]
                                    .filter((part) => part.length > 0)
                                    .join("\n");
                                  const truncationMarker = "\n[output truncated]";
                                  const combined =
                                    res.truncated ||
                                    output.length > MAX_COMMAND_OUTPUT_DISPLAY_CHARS
                                      ? `${output.slice(0, MAX_COMMAND_OUTPUT_DISPLAY_CHARS - truncationMarker.length)}${truncationMarker}`
                                      : output;
                                  if (isEffectful && res.timedOut) {
                                    const uncertainDetail = `Command "${approvedRunCommand!.command}" timed out while running; side effects are unknown and it was not retried automatically.\n${combined}`;
                                    yield* emitToolRow("failed", uncertainDetail, res.exitCode);
                                    return yield* new OpenAICommandError({
                                      code: "aborted",
                                      detail: `Local command "${approvedRunCommand!.command}" timed out with unknown side effects; reconcile workspace state before retrying.`,
                                    });
                                  }
                                  toolOutputText = combined;
                                  toolFailed = res.exitCode !== 0;
                                  toolExecuted = true;
                                  yield* emitToolRow(
                                    toolFailed ? "failed" : "completed",
                                    toolOutputText,
                                    res.exitCode,
                                  );
                                }
                              } else {
                                const toolAbortController = createAbortController();
                                const abortTool = () => {
                                  toolAbortController.abort();
                                };
                                yield* Ref.set(activeState.cancelInFlightRef, abortTool);
                                if (yield* Ref.get(activeState.interruptRequested)) {
                                  abortTool();
                                }

                                const mcpOutcome = yield* mcpClient
                                  .callTool({
                                    name: call.name,
                                    arguments: approvedMcpArgs,
                                    expectedProviderSessionId: liveCred?.providerSessionId,
                                    expectedCredential: credentialBeforeApproval ?? liveCred,
                                    signal: toolAbortController.signal,
                                  })
                                  .pipe(
                                    Effect.ensuring(
                                      Ref.update(activeState.cancelInFlightRef, (current) =>
                                        current === abortTool ? undefined : current,
                                      ),
                                    ),
                                    Effect.onInterrupt(() =>
                                      Effect.sync(abortTool).pipe(
                                        Effect.andThen(
                                          emitToolRow(
                                            "cancelled",
                                            `Tool call "${call.name}" was interrupted while in flight; its outcome is unknown.`,
                                          ).pipe(Effect.ignore),
                                        ),
                                      ),
                                    ),
                                    Effect.result,
                                  );

                                if (mcpOutcome._tag === "Failure") {
                                  const uncertain = mcpOutcome.failure.uncertainOutcome === true;
                                  if (isEffectful && uncertain) {
                                    const wasInterrupted = yield* Ref.get(
                                      activeState.interruptRequested,
                                    );
                                    const uncertainDetail = wasInterrupted
                                      ? `Tool call "${call.name}" was cancelled while in flight; its outcome is unknown and it was not retried.`
                                      : `Tool call "${call.name}" ended with an unknown outcome (${redactErrorText(mcpOutcome.failure.detail)}); side effects may have occurred and it was not retried automatically.`;
                                    yield* emitToolRow(
                                      wasInterrupted ? "cancelled" : "failed",
                                      uncertainDetail,
                                    );
                                    if (wasInterrupted) {
                                      yield* emitTerminalOnce({
                                        status: "interrupted",
                                        reason: "Turn interrupted.",
                                      });
                                      return true;
                                    }
                                    return yield* mcpOutcome.failure;
                                  }
                                  toolOutputText = `MCP tool error: ${redactErrorText(mcpOutcome.failure.detail)}`;
                                  toolFailed = true;
                                  yield* emitToolRow("failed", toolOutputText);
                                } else {
                                  if (mcpOutcome.success.refreshedTools !== undefined) {
                                    mcpCatalog = mcpOutcome.success.refreshedTools;
                                  }
                                  toolOutputText = formatMcpToolResultForOpenAI(
                                    mcpOutcome.success.result,
                                    { secretHeader: liveCred?.authorizationHeader },
                                  );
                                  toolFailed = mcpOutcome.success.result.isError === true;
                                  toolExecuted = true;
                                  yield* emitToolRow(
                                    toolFailed ? "failed" : "completed",
                                    toolOutputText,
                                  );
                                }
                              }
                            }
                          }
                        }
                      }
                    }
                  }

                  const segmentCommitted = yield* commitCallSegment({
                    leadingItems: leadingItemsForCall,
                    callItem,
                    outputText: toolOutputText,
                    hasPendingJournal: pendingJournaled,
                  });
                  if (
                    segmentCommitted &&
                    authorizedReconciledCallId !== undefined &&
                    toolExecuted &&
                    !toolFailed
                  ) {
                    const targetCallId = authorizedReconciledCallId;
                    yield* fallbackHistoryStore.clearInterruptedCalls({
                      scope: historyScope,
                      callIds: [targetCallId],
                    });
                    unresolvedInterruptedCalls = unresolvedInterruptedCalls.filter(
                      (entry) => entry.callId !== targetCallId,
                    );
                  }
                  if (callOrderIdx >= 0) {
                    nextUncommittedOrderIdx = callOrderIdx + 1;
                  }
                }

                if (nextUncommittedOrderIdx < extracted.orderedItems.length) {
                  yield* commitLeadingNonOrphanMessages(
                    extracted.orderedItems.slice(nextUncommittedOrderIdx),
                  );
                }
                return false;
              });

              if (shouldStopTurn) {
                return;
              }

              // Emit intermediate provider turn usage snapshot between continuation rounds.
              yield* emitEvent({
                type: "provider_turn.updated",
                driver: OPENAI_DRIVER_KIND,
                threadId: input.threadId,
                providerTurn: buildProviderTurn("running", null),
              });
            }
          });

          yield* Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              const exit = yield* Effect.exit(restore(execution));
              if (Exit.isFailure(exit)) {
                const interrupted =
                  Cause.hasInterruptsOnly(exit.cause) ||
                  (yield* Ref.get(activeState.interruptRequested));
                if (interrupted) {
                  yield* emitTerminalOnce({ status: "interrupted", reason: "Turn interrupted." });
                } else {
                  const failureOption = Cause.findErrorOption(exit.cause);
                  const rawFailure =
                    failureOption._tag === "Some" ? failureOption.value : Cause.squash(exit.cause);
                  if (isOpenAISdkError(rawFailure) && rawFailure.kind === "aborted") {
                    yield* emitTerminalOnce({ status: "interrupted", reason: "Turn cancelled." });
                  } else {
                    yield* emitTerminalOnce({
                      status: "failed",
                      failure: toSafeProviderFailure(rawFailure),
                    });
                  }
                }
              } else if (!terminalEmitted) {
                yield* emitTerminalOnce({ status: "completed" });
              }
            }),
          );
        },
        (effect, input) =>
          effect.pipe(
            Effect.ensuring(
              Ref.update(activeTurnRef, (current) =>
                current?.attemptId === input.attemptId ? undefined : current,
              ),
            ),
          ),
      );

      const startTurn: ProviderAdapter.ProviderAdapterV2SessionRuntime["startTurn"] = Effect.fn(
        "OpenAIAdapterV2.startTurn",
      )(function* (input) {
        if ((yield* Ref.get(sessionStopping)) || (yield* Ref.get(sessionClosed))) {
          return yield* new ProviderAdapter.ProviderAdapterSessionStoppedError({
            driver: OPENAI_DRIVER_KIND,
          });
        }
        const existingActive = yield* Ref.get(activeTurnRef);
        if (existingActive !== undefined) {
          return yield* new ProviderAdapter.ProviderAdapterTurnStartError({
            driver: OPENAI_DRIVER_KIND,
            threadId: input.threadId,
            providerThreadId: input.providerThread.id,
            runId: input.runId,
            cause: new Error("An OpenAI API turn is already running in this session."),
          });
        }

        const providerTurnId = IdAllocator.derive.providerTurn({
          driver: OPENAI_DRIVER_KIND,
          nativeTurnId: `${input.providerThread.id}:${input.attemptId}`,
        });
        const interruptRequested = yield* Ref.make(false);
        const cancelInFlightRef = yield* Ref.make<(() => void) | undefined>(undefined);
        const fiberRef = yield* Ref.make<Fiber.Fiber<void, never> | undefined>(undefined);
        const activeState: ActiveTurnState = {
          providerThreadId: input.providerThread.id,
          providerTurnId,
          runId: input.runId,
          attemptId: input.attemptId,
          interruptRequested,
          cancelInFlightRef,
          fiberRef,
        };
        yield* Ref.set(activeTurnRef, activeState);

        const fiber = yield* Effect.forkDetach(runTurnLoop(input, providerTurnId, activeState));
        yield* Ref.set(fiberRef, fiber);
      });

      const runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime = {
        instanceId: context.instanceId,
        driver: OPENAI_DRIVER_KIND,
        providerSessionId: openInput.providerSessionId,
        providerSession,
        canResumeAfterRestart: true,
        backgroundTasksEndWithProcess: true,
        events: Stream.fromQueue(eventQueue),
        getModelContextWindow: (selection) =>
          getOpenAIModelProfile(selection.model)?.contextWindowTokens,
        canReuseContextUsage: (previous, next) =>
          previous.instanceId === next.instanceId && previous.model === next.model,
        ensureThread,
        resumeThread,
        injectHistory,
        startTurn,
        resumeTurn: (input) => startTurn(ProviderAdapter.resumeTurnInput(input)),
        steerTurn: (input) =>
          Effect.fail(
            new ProviderAdapter.ProviderAdapterSteerRunUnsupportedError({
              driver: OPENAI_DRIVER_KIND,
              providerThreadId: input.providerThread.id,
            }),
          ),
        interruptTurn,
        respondToRuntimeRequest,
        readThreadSnapshot: (input) =>
          Effect.fail(
            new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
              driver: OPENAI_DRIVER_KIND,
              providerThreadId: input.providerThread.id,
              cause: new Error("OpenAI API stateless sessions do not support readThreadSnapshot."),
            }),
          ),
        rollbackThread,
        forkThread,
      };

      return runtime;
    }),
  };
});
