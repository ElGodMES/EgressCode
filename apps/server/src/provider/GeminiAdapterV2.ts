import {
  NonNegativeInt,
  PositiveInt,
  ProviderSetupError,
  RuntimeRequestId,
  TrimmedNonEmptyString,
  type GeminiAuthMode,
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
  type ProviderApprovalDecision,
  type ProviderInstanceId,
  type ProviderRequestKind,
  type ProviderThreadId,
  type ProviderTurnId,
  type TurnTokenUsage,
} from "@egresscode/contracts";
import * as IdAllocator from "@egresscode/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@egresscode/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@egresscode/provider-core/server/ProviderAdapter";
import { makeProviderFailureTurnItem } from "@egresscode/provider-core/server/failure";
import { ecOrchestrationSystemPrompt } from "@egresscode/provider-core/server/orchestrationInstructions";
import { turnScopedSelectionTransition } from "@egresscode/provider-core/server/selectionTransition";
import {
  makeOpenAIMcpClient,
  OPENAI_COMMAND_DEFAULT_MAX_OUTPUT_BYTES,
  OpenAICommandError,
  OpenAICommandHost,
  OpenAIMcpError,
  OpenAIProviderHost,
  type OpenAICommandHostService,
  type OpenAIMcpCallToolResult,
  type OpenAIMcpToolDefinition,
  type OpenAIProviderHostService,
} from "@egresscode/provider-openai/server";
import { stableStringify } from "@egresscode/shared/relaySigning";
import * as Cause from "effect/Cause";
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

import { ServerSettingsService } from "../serverSettings.ts";
import {
  calculateGeminiUsageCost,
  GeminiGateError,
  geminiMicroUsdToUsd,
  getGeminiModelProfile,
  makeGeminiRequestId,
  normalizeGeminiUsageMetadata,
  type GeminiAccountingService,
  type GeminiReservation,
  type GeminiSettlement,
  type GeminiUnresolvedHoldReason,
  type GeminiUsageTokensInput,
} from "../usage/GeminiAccounting.ts";
import type { GeminiAuth } from "./GeminiAuth.ts";
import {
  authorizeGeminiToolExecution,
  buildAuthorizedGeminiTools,
  GEMINI_LOCAL_RUN_COMMAND_TOOL,
  resolveEffectiveGeminiRuntimeMode,
  type GeminiToolPolicyContext,
} from "./GeminiToolPolicy.ts";
import {
  countVertexTokens,
  GEMINI_DRIVER_KIND,
  GeminiClientError,
  GeminiTestTransport,
  isGeminiClientError,
  redactGeminiSecrets,
  redactGeminiSecretsFull,
  streamVertexGenerateContent,
  validateGeminiProjectId,
  type GeminiContent,
  type GeminiCountTokensRequestBody,
  type GeminiFunctionCall,
  type GeminiPart,
  type GeminiVertexAuth,
} from "./GeminiVertexClient.ts";

const MAX_IDENTICAL_NO_PROGRESS_TOOL_ROUNDS = 25;
const MAX_TOOL_OUTPUT_CHARS = 48_000;
const MAX_COMMAND_OUTPUT_DISPLAY_CHARS = 32_000;
const ALLOWED_RUN_COMMAND_KEYS = new Set(["command", "args", "cwd", "timeoutMs"]);
const SUCCESSFUL_GEMINI_FINISH_REASONS = new Set(["STOP"]);

const GEMINI_PROVIDER_CAPABILITIES_V2: OrchestrationV2ProviderCapabilities = {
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
    defaultContextWindowTokens: 1_048_576,
    supportsNativeTaskManagement: false,
    supportsStructuredOutput: false,
    supportsReasoningEffort: false,
    supportsCostTelemetry: true,
    maxConcurrentSubagents: 0,
  },
};

export interface GeminiAdapterRuntimeContext {
  readonly instanceId: ProviderInstanceId;
  readonly authMode?: GeminiAuthMode | undefined;
  readonly gcpProjectId: string;
  readonly auth?: GeminiAuth | undefined;
  readonly accounting?: GeminiAccountingService | undefined;
}

const isGeminiGateError = Schema.is(GeminiGateError);
const isProviderSetupError = Schema.is(ProviderSetupError);
const isOpenAIMcpError = Schema.is(OpenAIMcpError);
const isOpenAICommandError = Schema.is(OpenAICommandError);

interface PendingApprovalResolution {
  readonly requestId: RuntimeRequestId;
  readonly decision: ProviderApprovalDecision;
}

interface PendingApprovalEntry {
  readonly requestId: RuntimeRequestId;
  readonly runId: ProviderAdapter.ProviderAdapterV2TurnInput["runId"];
  readonly decision: Deferred.Deferred<PendingApprovalResolution>;
}

interface ActiveTurnState {
  readonly providerThreadId: ProviderThreadId;
  readonly providerTurnId: ProviderTurnId;
  readonly runId: ProviderAdapter.ProviderAdapterV2TurnInput["runId"];
  readonly attemptId: ProviderAdapter.ProviderAdapterV2TurnInput["attemptId"];
  readonly interruptRequested: Ref.Ref<boolean>;
  readonly isInterruptedSync: () => boolean;
  readonly markInterruptedSync: () => void;
  readonly cancelInFlightRef: Ref.Ref<(() => void) | undefined>;
  readonly fiberRef: Ref.Ref<Fiber.Fiber<void, never> | undefined>;
}

interface TurnHistorySlice {
  readonly providerTurnId: ProviderTurnId;
  readonly startIndex: number;
  readonly endIndex: number;
}

interface ThreadHistoryState {
  readonly contents: Array<GeminiContent>;
  readonly turns: Array<TurnHistorySlice>;
  readonly pendingRoundLimitUserTexts: Array<string>;
}

interface ValidatedRunCommandArgs {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string | undefined;
  readonly timeoutMs: number | undefined;
}

function nowUtc(): Effect.Effect<DateTime.Utc> {
  return DateTime.now;
}

function createAbortController(): AbortController {
  return new AbortController();
}

function safeJsonStringify(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return "{}";
  }
}

interface ExecutedToolCallFingerprint {
  readonly name: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly output: string;
}

function buildToolRoundProgressSignature(
  calls: ReadonlyArray<ExecutedToolCallFingerprint>,
): string {
  return stableStringify(
    calls.map((entry) => ({
      name: entry.name,
      args: entry.args,
      output: entry.output,
    })),
  );
}

function toSafeProviderFailure(
  cause: unknown,
  knownSecrets?: ReadonlyArray<string>,
): OrchestrationV2ProviderFailure {
  if (isGeminiGateError(cause)) {
    const isUsageLimit =
      cause.code === "budget_unconfigured_zero_cap" ||
      cause.code === "spend_limit_exceeded" ||
      cause.code === "concurrency_limit_exceeded";
    return {
      class: isUsageLimit ? "usage_limit" : "validation_error",
      message: TrimmedNonEmptyString.make(redactGeminiSecrets(cause.detail, knownSecrets)),
      code: TrimmedNonEmptyString.make(cause.code),
      retryable: cause.code === "concurrency_limit_exceeded" || cause.code === "stale_policy",
      resetAt: null,
    };
  }
  if (isGeminiClientError(cause)) {
    const failureClass: OrchestrationV2ProviderFailure["class"] =
      cause.kind === "quota_exceeded" || cause.kind === "rate_limited"
        ? "usage_limit"
        : cause.kind === "unauthorized" ||
            cause.kind === "forbidden" ||
            cause.kind === "adc_unavailable" ||
            cause.kind === "corrupt_credentials" ||
            cause.kind === "storage_error"
          ? "permission_error"
          : cause.kind === "unreachable"
            ? "transport_error"
            : cause.kind === "missing_project_id" ||
                cause.kind === "invalid_project_id" ||
                cause.kind === "invalid_api_key" ||
                cause.kind === "invalid_request"
              ? "validation_error"
              : "provider_error";
    return {
      class: failureClass,
      message: TrimmedNonEmptyString.make(redactGeminiSecrets(cause.detail, knownSecrets)),
      code: TrimmedNonEmptyString.make(cause.kind),
      retryable: false,
      resetAt: null,
    };
  }
  if (isProviderSetupError(cause)) {
    return {
      class: "permission_error",
      message: TrimmedNonEmptyString.make(redactGeminiSecrets(cause.detail, knownSecrets)),
      code: TrimmedNonEmptyString.make("unauthorized"),
      retryable: false,
      resetAt: null,
    };
  }
  if (isOpenAIMcpError(cause)) {
    return {
      class: cause.code === "credential_mismatch" ? "permission_error" : "provider_error",
      message: TrimmedNonEmptyString.make(redactGeminiSecrets(cause.detail, knownSecrets)),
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
      message: TrimmedNonEmptyString.make(redactGeminiSecrets(cause.detail, knownSecrets)),
      code: TrimmedNonEmptyString.make(`command_${cause.code}`),
      retryable: false,
      resetAt: null,
    };
  }
  return {
    class: "provider_error",
    message: TrimmedNonEmptyString.make(
      "Gemini API turn failed due to an unexpected internal error.",
    ),
    code: TrimmedNonEmptyString.make("gemini_turn_failed"),
    retryable: false,
    resetAt: null,
  };
}

function buildSystemInstructionText(
  input: ProviderAdapter.ProviderAdapterV2TurnInput,
  hasEcMcp: boolean,
  hasDeviceTools: boolean,
): string {
  const sections: Array<string> = [
    "You are running inside Egress Code via the Vertex AI Gemini API. Use only the authorized tools declared in this session. Never invent tool results or claim actions you did not perform.",
  ];
  if (input.runtimePolicy.interactionMode === "plan") {
    sections.push(
      "Interaction mode is PLAN: inspect and analyze only. Do not attempt file edits or command execution.",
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

function buildUserTurnText(input: ProviderAdapter.ProviderAdapterV2TurnInput): string {
  const parts: Array<string> = [];
  const text = input.message.text.trim();
  if (text.length > 0) {
    parts.push(input.message.text);
  }
  if (input.message.attachments.length > 0) {
    const names = input.message.attachments
      .map((entry) => ("name" in entry ? entry.name : "attachment"))
      .join(", ");
    parts.push(`[Attachments referenced: ${names}]`);
  }
  return parts.join("\n\n");
}

function collectRecoveredUserTurnTexts(
  pendingTexts: ReadonlyArray<string>,
  currentUserText: string,
): Array<string> {
  const currentTrimmed = currentUserText.trim();
  const currentNormalized = currentTrimmed.toLowerCase();
  const next: Array<string> = [];
  const seen = new Set<string>();
  for (const entry of pendingTexts) {
    const trimmed = entry.trim();
    if (trimmed.length === 0) continue;
    const normalized = trimmed.toLowerCase();
    if (normalized === currentNormalized || seen.has(normalized)) continue;
    seen.add(normalized);
    next.push(entry);
  }
  if (currentTrimmed.length > 0) {
    next.push(currentUserText);
  }
  return next;
}

/**
 * Reconstruct model turn parts from streamed chunks while preserving every thoughtSignature
 * verbatim on thought, text, and functionCall parts for Vertex multi-turn tool continuity.
 */
function assembleModelPartsForHistory(
  rawParts: ReadonlyArray<GeminiPart>,
): ReadonlyArray<GeminiPart> {
  const assembled: Array<GeminiPart> = [];
  for (const part of rawParts) {
    if (part.functionCall) {
      assembled.push({
        functionCall: {
          ...(part.functionCall.id ? { id: part.functionCall.id } : {}),
          name: part.functionCall.name,
          args: part.functionCall.args ?? {},
        },
        ...(part.thoughtSignature !== undefined ? { thoughtSignature: part.thoughtSignature } : {}),
      });
      continue;
    }

    const isThought = part.thought === true;
    const text = typeof part.text === "string" ? part.text : undefined;
    const sig = part.thoughtSignature;
    const prev = assembled[assembled.length - 1];

    if (
      prev !== undefined &&
      !prev.functionCall &&
      (prev.thought === true) === isThought &&
      typeof prev.text === "string" &&
      text !== undefined &&
      (prev.thoughtSignature === undefined || sig === undefined)
    ) {
      assembled[assembled.length - 1] = {
        ...prev,
        text: prev.text + text,
        ...(sig !== undefined ? { thoughtSignature: sig } : {}),
      };
      continue;
    }

    if (text !== undefined || sig !== undefined) {
      assembled.push({
        ...(isThought ? { thought: true } : {}),
        ...(text !== undefined ? { text } : {}),
        ...(sig !== undefined ? { thoughtSignature: sig } : {}),
      });
    }
  }
  return assembled;
}

function formatMcpResultText(
  result: OpenAIMcpCallToolResult,
  secretHeader?: string,
  knownSecrets?: ReadonlyArray<string>,
): string {
  const parts: Array<string> = [];
  for (const item of result.content) {
    if (typeof item === "string") {
      parts.push(item);
      continue;
    }
    if (typeof item === "object" && item !== null) {
      const record = item as Record<string, unknown>;
      if (record.type === "text" && typeof record.text === "string") {
        parts.push(record.text);
        continue;
      }
      if (record.type === "resource" && typeof record.resource === "object" && record.resource) {
        const res = record.resource as Record<string, unknown>;
        if (typeof res.text === "string") {
          parts.push(res.text);
          continue;
        }
      }
      try {
        parts.push(JSON.stringify(item));
      } catch {
        parts.push("[unserializable tool content]");
      }
    }
  }
  let output = parts.join("\n");
  if (output.length === 0 && result.structuredContent !== undefined) {
    try {
      output = JSON.stringify(result.structuredContent);
    } catch {
      output = "[unserializable structured tool output]";
    }
  }
  if (output.length === 0) {
    output = result.isError ? "Tool returned an error without details." : "OK";
  }
  let sanitized = redactGeminiSecretsFull(output, knownSecrets);
  if (secretHeader && secretHeader.trim().length > 0) {
    const trimmedHeader = secretHeader.trim();
    const headerSecrets = new Set<string>([secretHeader, trimmedHeader]);
    const encodedHeader = encodeURIComponent(trimmedHeader);
    if (encodedHeader !== trimmedHeader) {
      headerSecrets.add(encodedHeader);
    }
    const bearerMatch = /^Bearer\s+(\S+)$/i.exec(trimmedHeader);
    const bareToken = bearerMatch?.[1];
    if (bareToken && bareToken.length > 0) {
      headerSecrets.add(bareToken);
      const encodedToken = encodeURIComponent(bareToken);
      if (encodedToken !== bareToken) {
        headerSecrets.add(encodedToken);
      }
    }
    for (const secret of headerSecrets) {
      sanitized = sanitized.split(secret).join("[REDACTED]");
    }
  }
  if (sanitized.length <= MAX_TOOL_OUTPUT_CHARS) {
    return sanitized;
  }
  return `${sanitized.slice(0, MAX_TOOL_OUTPUT_CHARS)}\n...[output truncated]`;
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
    const trimmed = rawArgs.cwd.trim();
    cwd = trimmed.length > 0 ? trimmed : undefined;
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

function classifyHoldReasonFromError(cause: unknown): GeminiUnresolvedHoldReason {
  if (isGeminiClientError(cause)) {
    if (cause.kind === "aborted") return "interrupted";
    if (cause.kind === "unreachable") return "transport_error";
    return "ambiguous_error";
  }
  return "ambiguous_error";
}

function normalizeGeminiFinishReason(finishReason: string | null | undefined): string | null {
  if (typeof finishReason !== "string") return null;
  const trimmed = finishReason.trim().toUpperCase();
  return trimmed.length > 0 ? trimmed : null;
}

function isTerminalGeminiFinishReason(finishReason: string | null): finishReason is string {
  return finishReason !== null && finishReason !== "FINISH_REASON_UNSPECIFIED";
}

function isSuccessfulGeminiFinishReason(finishReason: string | null): boolean {
  return finishReason !== null && SUCCESSFUL_GEMINI_FINISH_REASONS.has(finishReason);
}

function validateGeminiFunctionCallParts(rawParts: ReadonlyArray<GeminiPart>): string | undefined {
  for (const part of rawParts) {
    const call = part.functionCall;
    if (!call) continue;
    const raw = call as unknown as Readonly<Record<string, unknown>>;
    if (raw.willContinue === true || raw.partialArgs !== undefined) {
      return "Vertex AI returned an incomplete streamed functionCall part.";
    }
    if (typeof call.name !== "string" || call.name.trim().length === 0) {
      return "Vertex AI returned a functionCall without a valid tool name.";
    }
    if (
      call.args !== undefined &&
      (typeof call.args !== "object" || call.args === null || Array.isArray(call.args))
    ) {
      return `Vertex AI returned a malformed functionCall arguments payload for '${call.name.trim()}'.`;
    }
  }
  return undefined;
}

function extractObservedUsage(
  raw: {
    readonly promptTokenCount?: number | null | undefined;
    readonly cachedContentTokenCount?: number | null | undefined;
    readonly candidatesTokenCount?: number | null | undefined;
    readonly thoughtsTokenCount?: number | null | undefined;
  } | null,
): GeminiUsageTokensInput | undefined {
  if (!raw) return undefined;
  if (
    typeof raw.promptTokenCount !== "number" ||
    !Number.isSafeInteger(raw.promptTokenCount) ||
    raw.promptTokenCount < 0
  ) {
    return undefined;
  }
  const candidatesTokens =
    typeof raw.candidatesTokenCount === "number" &&
    Number.isSafeInteger(raw.candidatesTokenCount) &&
    raw.candidatesTokenCount >= 0
      ? raw.candidatesTokenCount
      : 0;
  const cachedInputTokens =
    typeof raw.cachedContentTokenCount === "number" &&
    Number.isSafeInteger(raw.cachedContentTokenCount) &&
    raw.cachedContentTokenCount >= 0 &&
    raw.cachedContentTokenCount <= raw.promptTokenCount
      ? raw.cachedContentTokenCount
      : 0;
  const thoughtsTokens =
    typeof raw.thoughtsTokenCount === "number" &&
    Number.isSafeInteger(raw.thoughtsTokenCount) &&
    raw.thoughtsTokenCount >= 0
      ? raw.thoughtsTokenCount
      : 0;
  return {
    inputTokens: raw.promptTokenCount,
    cachedInputTokens,
    candidatesTokens,
    thoughtsTokens,
  };
}

export const makeGeminiAdapterV2 = Effect.fn("GeminiAdapterV2.make")(function* (
  context: GeminiAdapterRuntimeContext,
): Effect.fn.Return<ProviderAdapter.ProviderAdapterV2["Service"], never, Scope.Scope> {
  const authMode = context.authMode ?? "adc";
  const testTransport = Option.getOrUndefined(yield* Effect.serviceOption(GeminiTestTransport));
  const mcpSessions = Option.getOrUndefined(
    yield* Effect.serviceOption(McpProviderSessions.McpProviderSessions),
  );
  const providerHost: OpenAIProviderHostService | undefined = Option.getOrUndefined(
    yield* Effect.serviceOption(OpenAIProviderHost),
  );
  const commandHost: OpenAICommandHostService | undefined = Option.getOrUndefined(
    yield* Effect.serviceOption(OpenAICommandHost),
  );
  const serverSettings = Option.getOrUndefined(yield* Effect.serviceOption(ServerSettingsService));

  // Per-providerThread conversation histories live across session restarts in this process.
  const threadHistoriesRef = yield* Ref.make(new Map<string, ThreadHistoryState>());

  const getOrCreateHistory = (providerThreadId: ProviderThreadId) =>
    Ref.modify(threadHistoriesRef, (map) => {
      const key = String(providerThreadId);
      const existing = map.get(key);
      if (existing) return [existing, map] as const;
      const created: ThreadHistoryState = {
        contents: [],
        turns: [],
        pendingRoundLimitUserTexts: [],
      };
      const next = new Map(map);
      next.set(key, created);
      return [created, next] as const;
    });

  return {
    instanceId: context.instanceId,
    driver: GEMINI_DRIVER_KIND,
    getCapabilities: () => Effect.succeed(GEMINI_PROVIDER_CAPABILITIES_V2),
    planSelectionTransition: () => Effect.succeed(turnScopedSelectionTransition()),
    openSession: Effect.fn("GeminiAdapterV2.openSession")(function* (openInput) {
      const openedAt = yield* nowUtc();
      const eventQueue = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      const sessionStopping = yield* Ref.make(false);
      const sessionClosed = yield* Ref.make(false);
      const activeTurnRef = yield* Ref.make<ActiveTurnState | undefined>(undefined);
      const pendingApprovalsRef = yield* Ref.make(new Map<string, PendingApprovalEntry>());
      const sessionApprovedFileEditsRef = yield* Ref.make(false);
      // Bind each API-key session to the credential epoch at session open to reject stale sessions.
      const sessionCredentialEpoch =
        authMode === "api-key" && context.auth ? context.auth.getCredentialEpoch() : undefined;
      let sessionCredentialFingerprint: string | undefined;
      const idAllocator = Option.getOrUndefined(
        yield* Effect.serviceOption(IdAllocator.IdAllocatorV2),
      );
      const sessionCwd =
        openInput.runtimePolicy.cwd && openInput.runtimePolicy.cwd.trim().length > 0
          ? openInput.runtimePolicy.cwd.trim()
          : ".";

      const providerSession: OrchestrationV2ProviderSession = {
        id: openInput.providerSessionId,
        driver: GEMINI_DRIVER_KIND,
        providerInstanceId: context.instanceId,
        status: "ready",
        cwd: TrimmedNonEmptyString.make(sessionCwd),
        model: TrimmedNonEmptyString.make(openInput.modelSelection.model),
        capabilities: GEMINI_PROVIDER_CAPABILITIES_V2,
        extensionStatuses: [],
        createdAt: openedAt,
        updatedAt: openedAt,
        lastError: null,
      };

      const emitEvent = (event: ProviderAdapter.ProviderAdapterV2Event): Effect.Effect<void> =>
        Ref.get(sessionClosed).pipe(
          Effect.flatMap((closed) =>
            closed ? Effect.void : Queue.offer(eventQueue, event).pipe(Effect.asVoid),
          ),
        );

      const withOptionalTestTransport = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        testTransport
          ? effect.pipe(Effect.provideService(GeminiTestTransport, testTransport))
          : effect;

      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          yield* Ref.set(sessionStopping, true);
          const active = yield* Ref.get(activeTurnRef);
          if (active) {
            active.markInterruptedSync();
            yield* Ref.set(active.interruptRequested, true);
            const cancel = yield* Ref.getAndSet(active.cancelInFlightRef, undefined);
            cancel?.();
            const fiber = yield* Ref.get(active.fiberRef);
            if (fiber) {
              yield* Fiber.interrupt(fiber).pipe(Effect.ignore);
            }
          }
          const pending = yield* Ref.getAndSet(pendingApprovalsRef, new Map());
          for (const entry of pending.values()) {
            yield* Deferred.succeed(entry.decision, {
              requestId: entry.requestId,
              decision: "cancel" as const,
            }).pipe(Effect.ignore);
          }
          yield* Ref.set(sessionClosed, true);
          yield* Queue.shutdown(eventQueue).pipe(Effect.ignore);
        }),
      );

      yield* emitEvent({
        type: "provider_session.updated",
        driver: GEMINI_DRIVER_KIND,
        providerSession,
      });

      const ensureThread: ProviderAdapter.ProviderAdapterV2SessionRuntime["ensureThread"] =
        Effect.fn("GeminiAdapterV2.ensureThread")(function* (input) {
          const now = yield* nowUtc();
          const nativeThreadId = `gemini_${input.threadId}`;
          const providerThreadId = IdAllocator.derive.providerThread({
            driver: GEMINI_DRIVER_KIND,
            nativeThreadId,
            providerInstanceId: context.instanceId,
          });
          yield* getOrCreateHistory(providerThreadId);
          const thread: OrchestrationV2ProviderThread = {
            id: providerThreadId,
            driver: GEMINI_DRIVER_KIND,
            providerInstanceId: context.instanceId,
            providerSessionId: openInput.providerSessionId,
            appThreadId: input.threadId,
            ownerNodeId: null,
            nativeThreadRef: {
              driver: GEMINI_DRIVER_KIND,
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
          yield* emitEvent({
            type: "provider_thread.updated",
            driver: GEMINI_DRIVER_KIND,
            providerThread: thread,
          });
          return thread;
        });

      const resumeThread: ProviderAdapter.ProviderAdapterV2SessionRuntime["resumeThread"] =
        Effect.fn("GeminiAdapterV2.resumeThread")(function* (input) {
          const now = yield* nowUtc();
          yield* getOrCreateHistory(input.providerThread.id);
          const resumed: OrchestrationV2ProviderThread = {
            ...input.providerThread,
            providerSessionId: openInput.providerSessionId,
            status: "idle",
            updatedAt: now,
          };
          yield* emitEvent({
            type: "provider_thread.updated",
            driver: GEMINI_DRIVER_KIND,
            providerThread: resumed,
          });
          return resumed;
        });

      const injectHistory: NonNullable<
        ProviderAdapter.ProviderAdapterV2SessionRuntime["injectHistory"]
      > = Effect.fn("GeminiAdapterV2.injectHistory")(function* (input) {
        const history = yield* getOrCreateHistory(input.providerThread.id);
        if (history.contents.length > 0) {
          return true;
        }
        const injectedUserTexts = new Set<string>();
        for (const msg of input.messages) {
          const text = msg.text.trim();
          if (text.length === 0) continue;
          const role = msg.role === "assistant" ? ("model" as const) : ("user" as const);
          history.contents.push({ role, parts: [{ text }] });
          if (role === "user") {
            injectedUserTexts.add(text.toLowerCase());
          }
        }
        if (history.pendingRoundLimitUserTexts.length > 0 && injectedUserTexts.size > 0) {
          const remaining = history.pendingRoundLimitUserTexts.filter((entry) => {
            const normalized = entry.trim().toLowerCase();
            return normalized.length > 0 && !injectedUserTexts.has(normalized);
          });
          history.pendingRoundLimitUserTexts.length = 0;
          history.pendingRoundLimitUserTexts.push(...remaining);
        }
        return true;
      });

      const rollbackThread: ProviderAdapter.ProviderAdapterV2SessionRuntime["rollbackThread"] =
        Effect.fn("GeminiAdapterV2.rollbackThread")(function* (input) {
          const now = yield* nowUtc();
          const history = yield* getOrCreateHistory(input.providerThread.id);
          if (input.target.type === "thread_start") {
            history.contents.length = 0;
            history.turns.length = 0;
          } else if (input.target.type === "provider_turn") {
            const targetTurnId = input.target.providerTurn.id;
            const idx = history.turns.findIndex((slice) => slice.providerTurnId === targetTurnId);
            if (idx >= 0) {
              const keepEnd = history.turns[idx]!.endIndex;
              history.contents.length = keepEnd;
              history.turns.length = idx + 1;
            }
          }
          history.pendingRoundLimitUserTexts.length = 0;
          const updatedThread: OrchestrationV2ProviderThread = {
            ...input.providerThread,
            providerSessionId: openInput.providerSessionId,
            status: "idle",
            lastRunOrdinal:
              input.target.appRunOrdinal > 0 ? PositiveInt.make(input.target.appRunOrdinal) : null,
            updatedAt: now,
          };
          yield* emitEvent({
            type: "provider_thread.updated",
            driver: GEMINI_DRIVER_KIND,
            providerThread: updatedThread,
          });
          const targetTurn =
            input.target.type === "provider_turn" ? input.target.providerTurn : undefined;
          const keptTurns =
            targetTurn !== undefined
              ? input.providerThreadTurns.filter((turn) => turn.ordinal <= targetTurn.ordinal)
              : [];
          return {
            providerThread: updatedThread,
            providerTurns: keptTurns,
            messages: [],
            runtimeRequests: [],
          };
        });

      const forkThread: ProviderAdapter.ProviderAdapterV2SessionRuntime["forkThread"] = Effect.fn(
        "GeminiAdapterV2.forkThread",
      )(function* (input) {
        const now = yield* nowUtc();
        const nativeThreadId = `gemini_${input.targetThreadId}_fork_${DateTime.toEpochMillis(now)}`;
        const targetProviderThreadId = IdAllocator.derive.providerThread({
          driver: GEMINI_DRIVER_KIND,
          nativeThreadId,
          providerInstanceId: context.instanceId,
        });
        const sourceHistory = yield* getOrCreateHistory(input.sourceProviderThread.id);
        let copiedContents = sourceHistory.contents.map((item) => ({
          role: item.role,
          parts: item.parts.map((part) => ({ ...part })),
        }));
        let copiedTurns = [...sourceHistory.turns];
        if (input.providerTurnId) {
          const idx = sourceHistory.turns.findIndex(
            (slice) => slice.providerTurnId === input.providerTurnId,
          );
          if (idx >= 0) {
            copiedContents = copiedContents.slice(0, sourceHistory.turns[idx]!.endIndex);
            copiedTurns = copiedTurns.slice(0, idx + 1);
          }
        }
        yield* Ref.update(threadHistoriesRef, (map) =>
          new Map(map).set(String(targetProviderThreadId), {
            contents: copiedContents,
            turns: copiedTurns,
            pendingRoundLimitUserTexts: [],
          }),
        );
        const forked: OrchestrationV2ProviderThread = {
          id: targetProviderThreadId,
          driver: GEMINI_DRIVER_KIND,
          providerInstanceId: context.instanceId,
          providerSessionId: openInput.providerSessionId,
          appThreadId: input.targetThreadId,
          ownerNodeId: input.ownerNodeId ?? null,
          nativeThreadRef: {
            driver: GEMINI_DRIVER_KIND,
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
        yield* emitEvent({
          type: "provider_thread.updated",
          driver: GEMINI_DRIVER_KIND,
          providerThread: forked,
        });
        return forked;
      });

      const respondToRuntimeRequest: ProviderAdapter.ProviderAdapterV2SessionRuntime["respondToRuntimeRequest"] =
        Effect.fn("GeminiAdapterV2.respondToRuntimeRequest")(function* (input) {
          const pending = (yield* Ref.get(pendingApprovalsRef)).get(String(input.requestId));
          if (!pending) {
            return yield* new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
              driver: GEMINI_DRIVER_KIND,
              requestId: input.requestId,
              cause: new Error(`No live pending Gemini approval request ${input.requestId}.`),
            });
          }
          const decision: ProviderApprovalDecision = input.decision ?? "decline";
          yield* Deferred.succeed(pending.decision, {
            requestId: input.requestId,
            decision,
          }).pipe(Effect.ignore);
        });

      const interruptTurn: ProviderAdapter.ProviderAdapterV2SessionRuntime["interruptTurn"] =
        Effect.fn("GeminiAdapterV2.interruptTurn")(function* (input) {
          const active = yield* Ref.get(activeTurnRef);
          if (
            !active ||
            active.providerThreadId !== input.providerThread.id ||
            active.providerTurnId !== input.providerTurnId
          ) {
            return;
          }
          active.markInterruptedSync();
          yield* Ref.set(active.interruptRequested, true);
          const cancel = yield* Ref.getAndSet(active.cancelInFlightRef, undefined);
          cancel?.();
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
          if (fiber) {
            yield* Effect.forkDetach(Fiber.interrupt(fiber));
          }
        });

      const runTurnLoop = Effect.fn("GeminiAdapterV2.runTurnLoop")(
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
          let cumulativeReasoningTokens = 0;
          let cumulativeCostMicroUsd = 0;
          let settledStepCount = 0;
          let unsettledStepCount = 0;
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
              ...(cumulativeReasoningTokens > 0
                ? { reasoningTokens: NonNegativeInt.make(cumulativeReasoningTokens) }
                : {}),
              ...(activeModelId ? { models: [TrimmedNonEmptyString.make(activeModelId)] } : {}),
              ...(settledStepCount > 0
                ? {
                    cost: {
                      amount: geminiMicroUsdToUsd(cumulativeCostMicroUsd),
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
                driver: GEMINI_DRIVER_KIND,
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

          const emitTerminalOnce = Effect.fn("GeminiAdapterV2.emitTerminalOnce")(function* (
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
              driver: GEMINI_DRIVER_KIND,
              threadId: input.threadId,
              providerTurn: buildProviderTurn(outcome.status, finishedAt),
            });
            yield* emitEvent({
              type: "provider_thread.updated",
              driver: GEMINI_DRIVER_KIND,
              providerThread: activeThreadState,
            });
            if (outcome.status === "failed") {
              const failureItemOrdinal = PositiveInt.make(Math.max(1, nextItemOrdinal + 1));
              const errorItem = makeProviderFailureTurnItem({
                driver: GEMINI_DRIVER_KIND,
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
                driver: GEMINI_DRIVER_KIND,
                turnItem: errorItem,
              });
              yield* Ref.update(activeTurnRef, (current) =>
                current?.attemptId === input.attemptId ? undefined : current,
              );
              yield* emitEvent({
                type: "turn.terminal",
                driver: GEMINI_DRIVER_KIND,
                providerThreadId: input.providerThread.id,
                providerTurnId,
                runOrdinal,
                failureItemOrdinal,
                status: "failed",
                failure: outcome.failure,
                threadDisposition: "reusable",
              });
            } else {
              yield* Ref.update(activeTurnRef, (current) =>
                current?.attemptId === input.attemptId ? undefined : current,
              );
              yield* emitEvent({
                type: "turn.terminal",
                driver: GEMINI_DRIVER_KIND,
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
            driver: GEMINI_DRIVER_KIND,
            providerThread: activeThreadState,
          });
          yield* emitEvent({
            type: "provider_turn.updated",
            driver: GEMINI_DRIVER_KIND,
            threadId: input.threadId,
            providerTurn: buildProviderTurn("running", null),
          });

          let activeTurnSecret: string | undefined;

          const execution = Effect.gen(function* () {
            if (!context.accounting) {
              return yield* new GeminiGateError({
                code: "accounting_unavailable",
                detail:
                  "Gemini API accounting service is unavailable; refusing to dispatch billable Vertex AI requests without spend gating.",
              });
            }
            const accounting = context.accounting;
            const adcProjectId =
              authMode === "adc" ? yield* validateGeminiProjectId(context.gcpProjectId) : null;
            if (authMode === "api-key" && !context.auth) {
              return yield* new GeminiClientError({
                kind: "unauthorized",
                detail: "Gemini API key authentication is not configured for this instance.",
              });
            }
            const resolveStepVertexAuth = Effect.fn("GeminiAdapterV2.resolveStepVertexAuth")(
              function* (): Effect.fn.Return<
                {
                  readonly vertexAuth: GeminiVertexAuth;
                  readonly fingerprint: string | undefined;
                },
                GeminiClientError
              > {
                if (authMode === "adc") {
                  return {
                    vertexAuth: { mode: "adc", projectId: adcProjectId! },
                    fingerprint: undefined,
                  };
                }
                const cred = yield* context.auth!.requireVerifiedCredential({
                  epoch: sessionCredentialEpoch,
                  fingerprint: sessionCredentialFingerprint,
                });
                sessionCredentialFingerprint = cred.fingerprint;
                activeTurnSecret = cred.apiKey;
                return {
                  vertexAuth: { mode: "api-key", apiKey: cred.apiKey },
                  fingerprint: cred.fingerprint,
                };
              },
            );
            const notifyIfKeyRejected = (
              fingerprint: string | undefined,
              error: GeminiClientError,
            ) =>
              authMode === "api-key" &&
              context.auth &&
              fingerprint !== undefined &&
              (error.kind === "unauthorized" || error.kind === "forbidden")
                ? context.auth.notifyCredentialRejected(fingerprint, error).pipe(Effect.ignore)
                : Effect.void;
            const modelId = input.modelSelection.model.trim();
            const profile = getGeminiModelProfile(modelId, authMode);
            if (!profile) {
              return yield* new GeminiGateError({
                code: "unknown_model_pricing",
                detail:
                  authMode === "api-key"
                    ? `Gemini model '${modelId}' is not in the supported Vertex AI express mode catalog.`
                    : `Gemini model '${modelId}' is not in the verified global Vertex Standard catalog.`,
              });
            }
            activeModelId = profile.id;

            const userText = buildUserTurnText(input);
            if (userText.trim().length === 0) {
              return yield* new GeminiClientError({
                kind: "invalid_request",
                detail: "Gemini API turns require a non-empty message.",
              });
            }

            // Initialize optional EC MCP client for coding tools when a live session credential exists.
            let mcpCatalog: ReadonlyArray<OpenAIMcpToolDefinition> = [];
            let mcpAvailable = false;
            let mcpSessionSecretHeader: string | undefined;
            let mcpProviderSessionId: string | undefined;
            let mcpAllowedMarketplaces: ReadonlyArray<string> | undefined;
            let mcpSubagent = false;
            let mcpDelegatedRole: string | undefined;
            let mcpHasDeviceTools = false;

            const mcpClient = mcpSessions
              ? yield* makeOpenAIMcpClient({
                  threadId: input.threadId,
                  instanceId: context.instanceId,
                  ...(providerHost?.createLongTimeoutMcpFetch
                    ? { createManagedFetch: providerHost.createLongTimeoutMcpFetch }
                    : {}),
                }).pipe(Effect.provideService(McpProviderSessions.McpProviderSessions, mcpSessions))
              : undefined;
            let mcpClientClosed = false;

            if (mcpClient) {
              const initOutcome = yield* mcpClient.ensureInitialized().pipe(Effect.result);
              if (initOutcome._tag === "Success") {
                mcpAvailable = true;
                mcpCatalog = initOutcome.success.tools;
                mcpSessionSecretHeader = initOutcome.success.credential.authorizationHeader;
                mcpProviderSessionId = initOutcome.success.credential.providerSessionId;
                mcpAllowedMarketplaces = initOutcome.success.credential.allowedMarketplaceIds;
                mcpSubagent = initOutcome.success.credential.subagent ?? false;
                mcpDelegatedRole = initOutcome.success.credential.delegatedRole;
                mcpHasDeviceTools =
                  initOutcome.success.credential.capabilities?.has("device") ?? false;
              }
            }

            const resolveAuthority = () =>
              providerHost
                ? providerHost
                    .resolveThreadAuthority(input.threadId)
                    .pipe(Effect.orElseSucceed(() => undefined))
                : Effect.undefined;

            const initialAuthority = yield* resolveAuthority();
            const ecProjectId = initialAuthority?.projectId ?? null;
            const agentId = initialAuthority?.delegatedRoles[0] ?? null;
            const parentThreadId = null;

            const buildPolicyContext = Effect.fn("GeminiAdapterV2.buildPolicyContext")(
              function* () {
                const authority = yield* resolveAuthority();
                if (authority?.deleted) {
                  return {
                    deleted: true,
                    workspaceRoot: authority.workspaceRoot,
                    policy: {
                      runtimeMode: input.runtimePolicy.runtimeMode,
                      maxRuntimeMode: input.runtimePolicy.maxRuntimeMode,
                      interactionMode: input.runtimePolicy.interactionMode,
                      subagent: true,
                      hasCommandHost: false,
                    } satisfies GeminiToolPolicyContext,
                  };
                }
                const validAuthority =
                  authority !== undefined && authority.projectId === input.appThread.projectId
                    ? authority
                    : undefined;
                const managedMaxRuntimeMode = serverSettings?.managedPolicy?.limits?.maxRuntimeMode;
                const effectiveMaxRuntimeMode =
                  input.runtimePolicy.maxRuntimeMode !== undefined &&
                  managedMaxRuntimeMode !== undefined
                    ? resolveEffectiveGeminiRuntimeMode(
                        input.runtimePolicy.maxRuntimeMode,
                        managedMaxRuntimeMode,
                      )
                    : (input.runtimePolicy.maxRuntimeMode ?? managedMaxRuntimeMode);
                const effectiveRuntimeMode = resolveEffectiveGeminiRuntimeMode(
                  validAuthority?.runtimeMode ?? input.runtimePolicy.runtimeMode,
                  effectiveMaxRuntimeMode,
                );
                const effectiveInteractionMode =
                  input.runtimePolicy.interactionMode === "plan" ||
                  validAuthority?.interactionMode === "plan"
                    ? "plan"
                    : input.runtimePolicy.interactionMode;
                const delegatedRole = mcpDelegatedRole ?? input.adaptiveInstructions?.delegatedRole;
                const normalizedDelegatedRole = delegatedRole?.trim().toLowerCase();
                const approvedSessionFileEdits = yield* Ref.get(sessionApprovedFileEditsRef);
                return {
                  deleted: false,
                  workspaceRoot: validAuthority?.workspaceRoot ?? input.runtimePolicy.cwd,
                  policy: {
                    runtimeMode: effectiveRuntimeMode,
                    maxRuntimeMode: effectiveMaxRuntimeMode,
                    interactionMode: effectiveInteractionMode,
                    subagent:
                      validAuthority?.isSubagent === true ||
                      mcpSubagent ||
                      input.appThread.lineage.relationshipToParent === "subagent" ||
                      input.appThread.delegatedFrom != null,
                    delegatedRole,
                    ancestorRoles: validAuthority?.delegatedRoles,
                    isIndependentReviewer:
                      validAuthority?.isIndependentReviewer === true ||
                      normalizedDelegatedRole === "reviewer" ||
                      normalizedDelegatedRole === "security-reviewer",
                    isLinkedEnvironment:
                      validAuthority?.isLinkedEnvironment === true ||
                      input.appThread.linkOrigin != null ||
                      input.appThread.delegatedFrom != null,
                    isIsolatedWorkspace:
                      validAuthority?.isIsolatedWorkspace === true ||
                      input.appThread.worktreePath !== null,
                    hasCommandHost:
                      commandHost !== undefined &&
                      mcpAvailable &&
                      mcpSessionSecretHeader !== undefined &&
                      mcpProviderSessionId !== undefined &&
                      validAuthority !== undefined,
                    allowedMarketplaceIds: mcpAllowedMarketplaces,
                    approvedSessionFileEdits,
                  } satisfies GeminiToolPolicyContext,
                };
              },
            );

            const requestToolApproval = Effect.fn("GeminiAdapterV2.requestToolApproval")(
              function* (approvalInput: {
                readonly toolName: string;
                readonly callId: string;
                readonly args: Readonly<Record<string, unknown>>;
                readonly requestKind: ProviderRequestKind;
                readonly oneShotOnly: boolean;
                readonly reason: string;
              }): Effect.fn.Return<ProviderApprovalDecision> {
                const fallbackRequestId = RuntimeRequestId.make(
                  `gemini_req_${String(input.attemptId)}_${approvalInput.callId}`,
                );
                const requestId = idAllocator
                  ? yield* idAllocator.allocate
                      .runtimeRequest({
                        driver: GEMINI_DRIVER_KIND,
                        providerTurnId,
                        nativeRequestId: approvalInput.callId,
                      })
                      .pipe(Effect.orElseSucceed(() => fallbackRequestId))
                  : fallbackRequestId;
                const approvalNow = yield* nowUtc();
                const nodeId = IdAllocator.derive.approvalNode({ requestId });
                const itemId = IdAllocator.derive.approvalTurnItem({ requestId });
                const deferred = yield* Deferred.make<PendingApprovalResolution>();
                yield* Ref.update(pendingApprovalsRef, (map) =>
                  new Map(map).set(String(requestId), {
                    requestId,
                    runId: input.runId,
                    decision: deferred,
                  }),
                );
                const nativeRef = {
                  driver: GEMINI_DRIVER_KIND,
                  nativeId: TrimmedNonEmptyString.make(approvalInput.callId),
                  strength: "strong" as const,
                };
                const node: OrchestrationV2ExecutionNode = {
                  id: nodeId,
                  threadId: input.threadId,
                  runId: input.runId,
                  parentNodeId: input.rootNodeId,
                  rootNodeId: input.rootNodeId,
                  providerThreadId: input.providerThread.id,
                  providerTurnId,
                  nativeItemRef: nativeRef,
                  kind: "approval_request",
                  status: "waiting",
                  countsForRun: false,
                  runtimeRequestId: requestId,
                  checkpointScopeId: null,
                  startedAt: approvalNow,
                  completedAt: null,
                };
                const approvalItem: OrchestrationV2TurnItem = {
                  id: itemId,
                  threadId: input.threadId,
                  runId: input.runId,
                  nodeId,
                  providerThreadId: input.providerThread.id,
                  providerTurnId,
                  nativeItemRef: nativeRef,
                  parentItemId: null,
                  ordinal: allocateOrdinal(),
                  status: "waiting",
                  title: `Approve ${approvalInput.toolName}`,
                  startedAt: approvalNow,
                  completedAt: null,
                  updatedAt: approvalNow,
                  type: "approval_request",
                  requestId,
                  requestKind: approvalInput.requestKind,
                  prompt: `${approvalInput.reason}\nArguments: ${redactGeminiSecrets(safeJsonStringify(approvalInput.args))}`,
                  reason: approvalInput.reason,
                };
                const requestRecord: OrchestrationV2RuntimeRequest = {
                  id: requestId,
                  nodeId,
                  providerTurnId,
                  nativeRequestRef: nativeRef,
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
                  driver: GEMINI_DRIVER_KIND,
                  node,
                });
                yield* emitEvent({
                  type: "turn_item.updated",
                  driver: GEMINI_DRIVER_KIND,
                  turnItem: approvalItem,
                });
                yield* emitEvent({
                  type: "runtime_request.updated",
                  driver: GEMINI_DRIVER_KIND,
                  threadId: input.threadId,
                  runtimeRequest: requestRecord,
                });

                const resolution = yield* Deferred.await(deferred).pipe(
                  Effect.ensuring(
                    Ref.update(pendingApprovalsRef, (map) => {
                      const next = new Map(map);
                      next.delete(String(requestId));
                      return next;
                    }),
                  ),
                );
                const resolvedAt = yield* nowUtc();
                yield* emitEvent({
                  type: "runtime_request.updated",
                  driver: GEMINI_DRIVER_KIND,
                  threadId: input.threadId,
                  runtimeRequest: {
                    ...requestRecord,
                    status: resolution.decision === "cancel" ? "cancelled" : "resolved",
                    resolvedAt,
                    decision: resolution.decision,
                  },
                });
                return resolution.decision;
              },
            );

            const history = yield* getOrCreateHistory(input.providerThread.id);
            const turnHistoryStart = history.contents.length;
            const userTurnTexts = collectRecoveredUserTurnTexts(
              history.pendingRoundLimitUserTexts,
              userText,
            );
            const userParts: Array<GeminiPart> =
              userTurnTexts.length > 0
                ? userTurnTexts.map((text) => ({ text }))
                : [{ text: userText }];
            const workingContents: Array<GeminiContent> = [
              ...history.contents,
              { role: "user", parts: userParts },
            ];

            const systemText = buildSystemInstructionText(input, mcpAvailable, mcpHasDeviceTools);
            const systemInstruction =
              systemText.trim().length > 0 ? { parts: [{ text: systemText }] } : undefined;

            try {
              let lastToolRoundSignature: string | undefined;
              let identicalToolRoundStreak = 0;
              for (let logicalStep = 0; ; logicalStep += 1) {
                if (yield* Ref.get(activeState.interruptRequested)) {
                  yield* emitTerminalOnce({ status: "interrupted", reason: "Turn interrupted." });
                  return;
                }

                const livePolicy = yield* buildPolicyContext();
                if (livePolicy.deleted) {
                  return yield* new GeminiClientError({
                    kind: "invalid_request",
                    detail: "Thread is no longer active.",
                  });
                }

                const tools = buildAuthorizedGeminiTools({
                  mcpCatalog,
                  policy: livePolicy.policy,
                });

                const countBody: GeminiCountTokensRequestBody = {
                  contents: workingContents,
                  ...(systemInstruction ? { systemInstruction } : {}),
                  ...(tools.length > 0 ? { tools } : {}),
                };

                const countStepAuth = yield* resolveStepVertexAuth();

                const countAbort = createAbortController();
                const cancelCount = () => countAbort.abort();
                yield* Ref.set(activeState.cancelInFlightRef, cancelCount);
                if (yield* Ref.get(activeState.interruptRequested)) {
                  cancelCount();
                }

                const counted = yield* withOptionalTestTransport(
                  countVertexTokens({
                    auth: countStepAuth.vertexAuth,
                    modelId: profile.id,
                    body: countBody,
                    signal: countAbort.signal,
                  }),
                ).pipe(
                  Effect.tapError((err) => notifyIfKeyRejected(countStepAuth.fingerprint, err)),
                  Effect.ensuring(
                    Ref.update(activeState.cancelInFlightRef, (current) =>
                      current === cancelCount ? undefined : current,
                    ),
                  ),
                );

                const requestId = makeGeminiRequestId({
                  threadId: String(input.threadId),
                  runAttemptId: String(input.attemptId),
                  logicalStep,
                });

                const assistantMessageId = IdAllocator.derive.messageFromProviderItem({
                  driver: GEMINI_DRIVER_KIND,
                  nativeItemId: `${input.attemptId}:step:${logicalStep}:assistant`,
                });
                const reasoningItemId = IdAllocator.derive.turnItemFromProviderItem({
                  driver: GEMINI_DRIVER_KIND,
                  nativeItemId: `${input.attemptId}:step:${logicalStep}:reasoning`,
                });
                let reasoningOrdinal: typeof NonNegativeInt.Type | undefined;
                const stepStartedAt = yield* nowUtc();
                let streamedAssistantText = "";
                let streamedReasoningText = "";
                let lastResponseId: string | null = null;
                let lastUsageMetadata: {
                  readonly promptTokenCount?: number | null | undefined;
                  readonly cachedContentTokenCount?: number | null | undefined;
                  readonly candidatesTokenCount?: number | null | undefined;
                  readonly thoughtsTokenCount?: number | null | undefined;
                } | null = null;

                const emitAssistantMessage = (streaming: boolean, text: string) => {
                  const message: OrchestrationV2ConversationMessage = {
                    id: assistantMessageId,
                    threadId: input.threadId,
                    runId: input.runId,
                    nodeId: input.rootNodeId,
                    role: "assistant",
                    createdBy: "agent",
                    creationSource: "provider",
                    text,
                    attachments: [],
                    streaming,
                    createdAt: stepStartedAt,
                    updatedAt: stepStartedAt,
                  };
                  Queue.offerUnsafe(eventQueue, {
                    type: "message.updated",
                    driver: GEMINI_DRIVER_KIND,
                    message,
                  });
                };

                const emitReasoningItem = (
                  status: "running" | "completed" | "cancelled",
                  text: string,
                ) => {
                  if (reasoningOrdinal === undefined) {
                    reasoningOrdinal = allocateOrdinal();
                  }
                  Queue.offerUnsafe(eventQueue, {
                    type: "turn_item.updated",
                    driver: GEMINI_DRIVER_KIND,
                    turnItem: {
                      id: reasoningItemId,
                      threadId: input.threadId,
                      runId: input.runId,
                      nodeId: input.rootNodeId,
                      providerThreadId: input.providerThread.id,
                      providerTurnId,
                      nativeItemRef: {
                        driver: GEMINI_DRIVER_KIND,
                        nativeId: TrimmedNonEmptyString.make(
                          `${input.attemptId}:step:${logicalStep}:reasoning`,
                        ),
                        strength: "strong",
                      },
                      parentItemId: null,
                      ordinal: reasoningOrdinal,
                      status,
                      title: "Thinking",
                      startedAt: stepStartedAt,
                      completedAt: status === "running" ? null : stepStartedAt,
                      updatedAt: stepStartedAt,
                      type: "reasoning",
                      text,
                      streaming: status === "running",
                    },
                  });
                };

                // Re-validate credential binding before reserving budget for the billable dispatch.
                const dispatchStepAuth = yield* resolveStepVertexAuth();

                // Mask from reserve through settlement so interruption cannot strand slots or funds.
                const streamExit = yield* Effect.uninterruptibleMask((restore) =>
                  Effect.gen(function* () {
                    if (yield* Ref.get(activeState.interruptRequested)) {
                      return { kind: "interrupted" as const };
                    }

                    const reservation: GeminiReservation = yield* accounting.reserve({
                      requestId,
                      instanceId: context.instanceId,
                      authMode,
                      modelId: profile.id,
                      countedInputTokens: counted.totalTokens,
                      endpoint: "global",
                      pricingTier: "standard",
                      modalities: ["text"],
                      hostedTools: [],
                      hasHostedTools: false,
                      attribution: {
                        gcpProjectId: adcProjectId,
                        gcpLocation: "global",
                        ecProjectId: ecProjectId ? String(ecProjectId) : null,
                        threadId: String(input.threadId),
                        agentId,
                        parentThreadId: parentThreadId ? String(parentThreadId) : null,
                        runAttemptId: String(input.attemptId),
                        logicalStep,
                      },
                    });

                    let dispatched = false;
                    let settled = false;

                    const settleSafely = (outcome: GeminiSettlement) =>
                      settled
                        ? Effect.void
                        : accounting.settle(requestId, outcome).pipe(
                            Effect.tap(() =>
                              Effect.sync(() => {
                                settled = true;
                              }),
                            ),
                            Effect.ignore,
                          );

                    const streamAbort = createAbortController();
                    const cancelStream = () => streamAbort.abort();

                    return yield* Effect.gen(function* () {
                      if (yield* Ref.get(activeState.interruptRequested)) {
                        yield* settleSafely({
                          kind: "released_unsent",
                          reason: "interrupted_before_dispatch",
                        });
                        return { kind: "interrupted" as const };
                      }

                      yield* Ref.set(activeState.cancelInFlightRef, cancelStream);
                      if (yield* Ref.get(activeState.interruptRequested)) {
                        cancelStream();
                        yield* settleSafely({
                          kind: "released_unsent",
                          reason: "interrupted_before_dispatch",
                        });
                        return { kind: "interrupted" as const };
                      }

                      // Single billable dispatch, never auto-retried. `dispatched` flips
                      // synchronously inside `streamVertexGenerateContent` immediately before
                      // transport `fetch`, after preflight, ADC, payload, and abort checks.
                      const exit = yield* Effect.exit(
                        restore(
                          Effect.suspend(() => {
                            if (streamAbort.signal.aborted || activeState.isInterruptedSync()) {
                              return Effect.fail(
                                new GeminiClientError({
                                  kind: "aborted",
                                  detail:
                                    "Vertex AI generation request was cancelled before dispatch.",
                                }),
                              );
                            }
                            return withOptionalTestTransport(
                              streamVertexGenerateContent({
                                auth: dispatchStepAuth.vertexAuth,
                                modelId: profile.id,
                                body: {
                                  ...countBody,
                                  generationConfig: {
                                    maxOutputTokens: reservation.enforcedMaxOutputTokens,
                                  },
                                },
                                signal: streamAbort.signal,
                                isCancelled: () =>
                                  streamAbort.signal.aborted || activeState.isInterruptedSync(),
                                onDispatch: () => {
                                  dispatched = true;
                                },
                                onChunk: (chunk) => {
                                  if (
                                    typeof chunk.responseId === "string" &&
                                    chunk.responseId.trim().length > 0
                                  ) {
                                    lastResponseId = chunk.responseId.trim();
                                  }
                                  if (chunk.usageMetadata) {
                                    lastUsageMetadata = chunk.usageMetadata;
                                  }
                                  const parts = chunk.candidates?.[0]?.content?.parts ?? [];
                                  for (const part of parts) {
                                    if (
                                      part.thought === true &&
                                      typeof part.text === "string" &&
                                      part.text.length > 0
                                    ) {
                                      streamedReasoningText += part.text;
                                      emitReasoningItem("running", streamedReasoningText);
                                    } else if (
                                      !part.thought &&
                                      typeof part.text === "string" &&
                                      part.text.length > 0
                                    ) {
                                      streamedAssistantText += part.text;
                                      emitAssistantMessage(true, streamedAssistantText);
                                    }
                                  }
                                },
                              }),
                            );
                          }),
                        ),
                      );

                      const wasInterrupted =
                        (yield* Ref.get(activeState.interruptRequested)) ||
                        (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));

                      if (!dispatched) {
                        const errOpt = Exit.isFailure(exit)
                          ? Cause.findErrorOption(exit.cause)
                          : Option.none();
                        const rawErr: GeminiClientError | undefined =
                          errOpt._tag === "Some"
                            ? errOpt.value
                            : Exit.isFailure(exit) && !wasInterrupted
                              ? new GeminiClientError({
                                  kind: "upstream_error",
                                  detail: redactGeminiSecrets(String(Cause.squash(exit.cause))),
                                })
                              : undefined;
                        const releaseReason =
                          wasInterrupted || rawErr?.kind === "aborted"
                            ? "interrupted_before_dispatch"
                            : (rawErr?.kind ?? "failed_before_dispatch");
                        yield* settleSafely({
                          kind: "released_unsent",
                          reason: releaseReason,
                        });
                        if (wasInterrupted || rawErr?.kind === "aborted") {
                          return { kind: "interrupted" as const };
                        }
                        if (rawErr) {
                          yield* notifyIfKeyRejected(dispatchStepAuth.fingerprint, rawErr);
                          return { kind: "failed" as const, error: rawErr };
                        }
                        return { kind: "interrupted" as const };
                      }

                      if (wasInterrupted) {
                        unsettledStepCount += 1;
                        if (streamedReasoningText.length > 0) {
                          emitReasoningItem("cancelled", streamedReasoningText);
                        }
                        if (streamedAssistantText.length > 0) {
                          emitAssistantMessage(false, streamedAssistantText);
                        }
                        yield* settleSafely({
                          kind: "unresolved_hold",
                          reason: "interrupted",
                          responseId: lastResponseId,
                          observedUsage: extractObservedUsage(lastUsageMetadata),
                          detail: "Vertex AI generation stream was interrupted in flight.",
                        });
                        return { kind: "interrupted" as const };
                      }

                      if (Exit.isFailure(exit)) {
                        unsettledStepCount += 1;
                        const errOpt = Cause.findErrorOption(exit.cause);
                        const rawErr: GeminiClientError =
                          errOpt._tag === "Some"
                            ? errOpt.value
                            : new GeminiClientError({
                                kind: "upstream_error",
                                detail: redactGeminiSecrets(String(Cause.squash(exit.cause))),
                              });
                        const holdReason = classifyHoldReasonFromError(rawErr);
                        if (streamedReasoningText.length > 0) {
                          emitReasoningItem("cancelled", streamedReasoningText);
                        }
                        if (streamedAssistantText.length > 0) {
                          emitAssistantMessage(false, streamedAssistantText);
                        }
                        yield* settleSafely({
                          kind: "unresolved_hold",
                          reason: holdReason,
                          responseId: lastResponseId,
                          observedUsage: extractObservedUsage(lastUsageMetadata),
                          detail: redactGeminiSecrets(
                            rawErr.detail,
                            activeTurnSecret ? [activeTurnSecret] : undefined,
                          ),
                        });
                        yield* notifyIfKeyRejected(dispatchStepAuth.fingerprint, rawErr);
                        return { kind: "failed" as const, error: rawErr };
                      }

                      const result = exit.value;
                      const normalizedFinishReason = normalizeGeminiFinishReason(
                        result.finishReason,
                      );
                      const hasTerminalFinish =
                        isTerminalGeminiFinishReason(normalizedFinishReason);
                      const isSuccessfulFinish =
                        isSuccessfulGeminiFinishReason(normalizedFinishReason);

                      if (streamedReasoningText.length > 0) {
                        emitReasoningItem(
                          isSuccessfulFinish ? "completed" : "cancelled",
                          streamedReasoningText,
                        );
                      }
                      if (streamedAssistantText.length > 0) {
                        emitAssistantMessage(false, streamedAssistantText);
                      }

                      const normalizedUsage = normalizeGeminiUsageMetadata(result.usageMetadata);

                      // Settle spend based on terminal delivery and usage independently of finish outcome.
                      if (!hasTerminalFinish || normalizedUsage === null) {
                        unsettledStepCount += 1;
                        const holdReason: GeminiUnresolvedHoldReason = !hasTerminalFinish
                          ? "stream_incomplete"
                          : "missing_usage";
                        yield* settleSafely({
                          kind: "unresolved_hold",
                          reason: holdReason,
                          responseId: result.responseId ?? lastResponseId,
                          observedUsage: extractObservedUsage(result.usageMetadata),
                          detail: !hasTerminalFinish
                            ? "Vertex AI stream ended without a terminal finishReason."
                            : "Vertex AI stream lacked reliable text-only usageMetadata.",
                        });
                      } else {
                        const settledResponseId = result.responseId ?? requestId;
                        const primarySettleExit = yield* Effect.exit(
                          accounting.settle(requestId, {
                            kind: "settled",
                            responseId: settledResponseId,
                            usage: {
                              inputTokens: normalizedUsage.inputTokens,
                              cachedInputTokens: normalizedUsage.cachedInputTokens,
                              candidatesTokens: normalizedUsage.candidatesTokens,
                              thoughtsTokens: normalizedUsage.thoughtsTokens,
                            },
                          }),
                        );
                        if (Exit.isSuccess(primarySettleExit)) {
                          settled = true;
                          const cost = calculateGeminiUsageCost(
                            reservation.rateSnapshot,
                            normalizedUsage,
                          );
                          settledStepCount += 1;
                          cumulativeInputTokens += normalizedUsage.inputTokens;
                          cumulativeOutputTokens += normalizedUsage.outputTokens;
                          cumulativeCachedInputTokens += normalizedUsage.cachedInputTokens;
                          cumulativeReasoningTokens += normalizedUsage.thoughtsTokens;
                          cumulativeCostMicroUsd += cost.totalMicroUsd;
                          const usageUpdatedAt = DateTime.formatIso(yield* nowUtc());
                          latestContextUsage = {
                            usedTokens: normalizedUsage.inputTokens + normalizedUsage.outputTokens,
                            maxTokens: profile.contextWindowTokens,
                            inputTokens: normalizedUsage.inputTokens,
                            outputTokens: normalizedUsage.outputTokens,
                            ...(normalizedUsage.cachedInputTokens > 0
                              ? { cachedInputTokens: normalizedUsage.cachedInputTokens }
                              : {}),
                            ...(normalizedUsage.thoughtsTokens > 0
                              ? { reasoningTokens: normalizedUsage.thoughtsTokens }
                              : {}),
                            updatedAt: usageUpdatedAt,
                          };
                        } else {
                          unsettledStepCount += 1;
                          yield* settleSafely({
                            kind: "unresolved_hold",
                            reason: "ambiguous_error",
                            responseId: settledResponseId,
                            observedUsage: {
                              inputTokens: normalizedUsage.inputTokens,
                              cachedInputTokens: normalizedUsage.cachedInputTokens,
                              candidatesTokens: normalizedUsage.candidatesTokens,
                              thoughtsTokens: normalizedUsage.thoughtsTokens,
                            },
                            detail:
                              "Primary Gemini settlement failed after dispatch; held conservatively to release concurrency slot.",
                          });
                        }
                      }

                      if (!hasTerminalFinish) {
                        return {
                          kind: "failed" as const,
                          error: new GeminiClientError({
                            kind: "protocol_error",
                            detail:
                              "Vertex AI stream ended prematurely without a terminal finishReason; conservative budget hold recorded.",
                          }),
                        };
                      }

                      if (!isSuccessfulFinish) {
                        return {
                          kind: "failed" as const,
                          error: new GeminiClientError({
                            kind: "upstream_error",
                            detail: `Vertex AI generation ended unsuccessfully with finishReason '${normalizedFinishReason}'.`,
                          }),
                        };
                      }

                      const invalidCallDetail = validateGeminiFunctionCallParts(result.rawParts);
                      if (invalidCallDetail !== undefined) {
                        return {
                          kind: "failed" as const,
                          error: new GeminiClientError({
                            kind: "protocol_error",
                            detail: invalidCallDetail,
                          }),
                        };
                      }

                      return { kind: "completed" as const, result };
                    }).pipe(
                      Effect.ensuring(
                        Effect.gen(function* () {
                          yield* Ref.update(activeState.cancelInFlightRef, (current) =>
                            current === cancelStream ? undefined : current,
                          );
                          if (!settled) {
                            yield* settleSafely(
                              dispatched
                                ? {
                                    kind: "unresolved_hold",
                                    reason: "ambiguous_error",
                                    responseId: lastResponseId,
                                    observedUsage: extractObservedUsage(lastUsageMetadata),
                                    detail:
                                      "Vertex AI request exited before settlement completed; conservative hold recorded.",
                                  }
                                : {
                                    kind: "released_unsent",
                                    reason: "interrupted_before_dispatch",
                                  },
                            );
                          }
                        }),
                      ),
                    );
                  }),
                );

                if (streamExit.kind === "interrupted") {
                  yield* emitTerminalOnce({ status: "interrupted", reason: "Turn interrupted." });
                  return;
                }
                if (streamExit.kind === "failed") {
                  return yield* streamExit.error;
                }

                const assembledParts = assembleModelPartsForHistory(streamExit.result.rawParts);
                if (assembledParts.length > 0) {
                  workingContents.push({ role: "model", parts: assembledParts });
                }

                const functionCalls: Array<GeminiFunctionCall> = assembledParts
                  .map((part) => part.functionCall)
                  .filter((call): call is GeminiFunctionCall => call !== undefined);

                if (functionCalls.length === 0) {
                  // Commit conversation history for follow-ups.
                  history.contents.length = 0;
                  history.contents.push(...workingContents);
                  history.turns.push({
                    providerTurnId,
                    startIndex: turnHistoryStart,
                    endIndex: history.contents.length,
                  });
                  history.pendingRoundLimitUserTexts.length = 0;
                  if (mcpClient && !mcpClientClosed) {
                    mcpClientClosed = true;
                    yield* mcpClient.close.pipe(Effect.ignore);
                  }
                  yield* emitTerminalOnce({ status: "completed" });
                  return;
                }

                const responseParts: Array<GeminiPart> = [];
                const executedToolCalls: Array<ExecutedToolCallFingerprint> = [];
                for (let callIdx = 0; callIdx < functionCalls.length; callIdx += 1) {
                  const call = functionCalls[callIdx]!;
                  if (yield* Ref.get(activeState.interruptRequested)) {
                    yield* emitTerminalOnce({ status: "interrupted", reason: "Turn interrupted." });
                    return;
                  }

                  const callId = call.id?.trim() || `step${logicalStep}_call${callIdx}`;
                  const toolArgs =
                    typeof call.args === "object" && call.args !== null && !Array.isArray(call.args)
                      ? call.args
                      : {};
                  const toolStartedAt = yield* nowUtc();
                  const toolNativeId = `${input.attemptId}:step:${logicalStep}:tool:${callId}`;
                  const toolItemId = IdAllocator.derive.turnItemFromProviderItem({
                    driver: GEMINI_DRIVER_KIND,
                    nativeItemId: toolNativeId,
                  });
                  const toolOrdinal = allocateOrdinal();
                  const isLocalCommand = call.name === GEMINI_LOCAL_RUN_COMMAND_TOOL;

                  const emitToolRow = Effect.fn("GeminiAdapterV2.emitToolRow")(function* (
                    status: "running" | "completed" | "failed" | "cancelled",
                    outputText?: string,
                    exitCode?: number | null,
                  ) {
                    const updatedAt = yield* nowUtc();
                    const completedAt = status === "running" ? null : updatedAt;
                    const nativeItemRef = {
                      driver: GEMINI_DRIVER_KIND,
                      nativeId: TrimmedNonEmptyString.make(toolNativeId),
                      strength: "strong" as const,
                    };
                    if (isLocalCommand) {
                      yield* emitEvent({
                        type: "turn_item.updated",
                        driver: GEMINI_DRIVER_KIND,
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
                          input: safeJsonStringify(toolArgs),
                          ...(outputText !== undefined ? { output: outputText } : {}),
                          ...(exitCode !== undefined && exitCode !== null
                            ? { exitCode, outputIndicatesFailure: exitCode !== 0 }
                            : {}),
                        },
                      });
                    } else {
                      yield* emitEvent({
                        type: "turn_item.updated",
                        driver: GEMINI_DRIVER_KIND,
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
                          input: toolArgs,
                          ...(outputText !== undefined ? { output: outputText } : {}),
                        },
                      });
                    }
                  });

                  let toolOutput = "";
                  const preLive = yield* buildPolicyContext();
                  const preDecision = preLive.deleted
                    ? ({
                        decision: "deny",
                        category: "unknown_or_mutating",
                        reason: "Thread is no longer active.",
                      } as const)
                    : authorizeGeminiToolExecution({
                        toolName: call.name,
                        args: toolArgs,
                        mcpCatalog,
                        policy: preLive.policy,
                      });

                  if (preDecision.decision === "deny") {
                    toolOutput = `Tool call denied by server policy: ${preDecision.reason}`;
                    yield* emitToolRow("cancelled", toolOutput);
                  } else {
                    let approved = true;
                    let explicitOneShotConsent = false;
                    if (preDecision.decision === "require_approval") {
                      const decision = yield* requestToolApproval({
                        toolName: call.name,
                        callId,
                        args: toolArgs,
                        requestKind: preDecision.requestKind,
                        oneShotOnly: preDecision.oneShotOnly,
                        reason: preDecision.reason,
                      });
                      if (decision === "decline" || decision === "cancel") {
                        approved = false;
                        toolOutput = `Tool call "${call.name}" was ${decision === "cancel" ? "cancelled" : "declined"} by the user.`;
                        yield* emitToolRow("cancelled", toolOutput);
                        if (
                          decision === "cancel" &&
                          (yield* Ref.get(activeState.interruptRequested))
                        ) {
                          yield* emitTerminalOnce({
                            status: "interrupted",
                            reason: "Turn interrupted.",
                          });
                          return;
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
                      const postLive = yield* buildPolicyContext();
                      const postDecision = postLive.deleted
                        ? ({
                            decision: "deny",
                            category: "unknown_or_mutating",
                            reason: "Thread is no longer active.",
                          } as const)
                        : authorizeGeminiToolExecution({
                            toolName: call.name,
                            args: toolArgs,
                            mcpCatalog,
                            policy: postLive.policy,
                          });
                      if (postDecision.decision === "deny") {
                        toolOutput = `Tool call denied after revalidation: ${postDecision.reason}`;
                        yield* emitToolRow("cancelled", toolOutput);
                        approved = false;
                      } else if (
                        postDecision.decision === "require_approval" &&
                        !explicitOneShotConsent
                      ) {
                        toolOutput = `Tool call denied after revalidation: ${postDecision.reason}`;
                        yield* emitToolRow("cancelled", toolOutput);
                        approved = false;
                      }
                    }

                    if (approved) {
                      yield* emitToolRow("running");
                      if (isLocalCommand) {
                        const validatedCmd = validateRunCommandArgs(toolArgs);
                        if (!validatedCmd.ok) {
                          toolOutput = `Tool call rejected: ${validatedCmd.error}`;
                          yield* emitToolRow("failed", toolOutput);
                        } else if (
                          !commandHost ||
                          !mcpSessionSecretHeader ||
                          !mcpProviderSessionId
                        ) {
                          toolOutput = "Local command host is unavailable.";
                          yield* emitToolRow("failed", toolOutput);
                        } else {
                          const cmdResult = yield* commandHost
                            .run(
                              {
                                threadId: input.threadId,
                                instanceId: context.instanceId,
                                runId: input.runId,
                                attemptId: input.attemptId,
                                mcpAuthorizationHeader: mcpSessionSecretHeader,
                                mcpProviderSessionId,
                                explicitOneShotConsent,
                                command: validatedCmd.value.command,
                                args: validatedCmd.value.args,
                                cwd: validatedCmd.value.cwd,
                                timeoutMs: validatedCmd.value.timeoutMs,
                                maxOutputBytes: OPENAI_COMMAND_DEFAULT_MAX_OUTPUT_BYTES,
                              },
                              (chunk) => {
                                Queue.offerUnsafe(eventQueue, {
                                  type: "command_output.delta",
                                  driver: GEMINI_DRIVER_KIND,
                                  threadId: input.threadId,
                                  itemId: toolItemId,
                                  chunk,
                                });
                              },
                            )
                            .pipe(Effect.result);
                          if (cmdResult._tag === "Failure") {
                            toolOutput = `Command failed: ${redactGeminiSecrets(
                              cmdResult.failure.detail,
                              activeTurnSecret ? [activeTurnSecret] : undefined,
                            )}`;
                            yield* emitToolRow("failed", toolOutput);
                          } else {
                            const res = cmdResult.success;
                            toolOutput = [
                              res.stdout,
                              res.stderr.length > 0 ? `[stderr]\n${res.stderr}` : "",
                              res.timedOut ? "[timed out]" : "",
                              res.truncated ? "[output truncated]" : "",
                              `exitCode=${res.exitCode ?? "null"}`,
                            ]
                              .filter((part) => part.length > 0)
                              .join("\n")
                              .slice(0, MAX_COMMAND_OUTPUT_DISPLAY_CHARS);
                            yield* emitToolRow(
                              res.exitCode === 0 ? "completed" : "failed",
                              toolOutput,
                              res.exitCode,
                            );
                          }
                        }
                      } else if (!mcpClient) {
                        toolOutput = "EC MCP session is unavailable.";
                        yield* emitToolRow("failed", toolOutput);
                      } else {
                        const toolAbort = createAbortController();
                        const cancelTool = () => toolAbort.abort();
                        yield* Ref.set(activeState.cancelInFlightRef, cancelTool);
                        const mcpOutcome = yield* mcpClient
                          .callTool({
                            name: call.name,
                            arguments: toolArgs,
                            expectedProviderSessionId: mcpProviderSessionId,
                            signal: toolAbort.signal,
                          })
                          .pipe(
                            Effect.ensuring(
                              Ref.update(activeState.cancelInFlightRef, (current) =>
                                current === cancelTool ? undefined : current,
                              ),
                            ),
                            Effect.result,
                          );
                        if (mcpOutcome._tag === "Failure") {
                          toolOutput = `MCP tool error: ${redactGeminiSecrets(
                            mcpOutcome.failure.detail,
                            activeTurnSecret ? [activeTurnSecret] : undefined,
                          )}`;
                          yield* emitToolRow("failed", toolOutput);
                        } else {
                          if (mcpOutcome.success.refreshedTools) {
                            mcpCatalog = mcpOutcome.success.refreshedTools;
                          }
                          toolOutput = formatMcpResultText(
                            mcpOutcome.success.result,
                            mcpSessionSecretHeader,
                            activeTurnSecret ? [activeTurnSecret] : undefined,
                          );
                          yield* emitToolRow(
                            mcpOutcome.success.result.isError ? "failed" : "completed",
                            toolOutput,
                          );
                        }
                      }
                    }
                  }

                  executedToolCalls.push({
                    name: call.name,
                    args: toolArgs,
                    output: toolOutput,
                  });
                  responseParts.push({
                    functionResponse: {
                      ...(call.id ? { id: call.id } : {}),
                      name: call.name,
                      response: { output: toolOutput },
                    },
                  });
                }

                const roundSignature = buildToolRoundProgressSignature(executedToolCalls);
                if (roundSignature === lastToolRoundSignature) {
                  identicalToolRoundStreak += 1;
                } else {
                  lastToolRoundSignature = roundSignature;
                  identicalToolRoundStreak = 1;
                }
                if (identicalToolRoundStreak >= MAX_IDENTICAL_NO_PROGRESS_TOOL_ROUNDS) {
                  history.pendingRoundLimitUserTexts.length = 0;
                  history.pendingRoundLimitUserTexts.push(...userTurnTexts);
                  return yield* new GeminiClientError({
                    kind: "invalid_request",
                    detail: `Gemini API turn stopped after ${MAX_IDENTICAL_NO_PROGRESS_TOOL_ROUNDS} consecutive identical tool rounds without progress.`,
                  });
                }

                workingContents.push({ role: "user", parts: responseParts });
                yield* emitEvent({
                  type: "provider_turn.updated",
                  driver: GEMINI_DRIVER_KIND,
                  threadId: input.threadId,
                  providerTurn: buildProviderTurn("running", null),
                });
              }
            } finally {
              if (mcpClient && !mcpClientClosed) {
                mcpClientClosed = true;
                yield* mcpClient.close.pipe(Effect.ignore);
              }
            }
          });

          const guardedExecution =
            authMode === "api-key" && context.auth
              ? Effect.scoped(context.auth.withAccess(execution))
              : execution;

          yield* Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              const exit = yield* Effect.exit(restore(guardedExecution));
              if (Exit.isFailure(exit)) {
                const interrupted =
                  Cause.hasInterruptsOnly(exit.cause) ||
                  (yield* Ref.get(activeState.interruptRequested));
                if (interrupted) {
                  yield* emitTerminalOnce({ status: "interrupted", reason: "Turn interrupted." });
                } else {
                  const errOpt = Cause.findErrorOption(exit.cause);
                  const rawFailure =
                    errOpt._tag === "Some" ? errOpt.value : Cause.squash(exit.cause);
                  if (isGeminiClientError(rawFailure) && rawFailure.kind === "aborted") {
                    yield* emitTerminalOnce({ status: "interrupted", reason: "Turn cancelled." });
                  } else {
                    yield* emitTerminalOnce({
                      status: "failed",
                      failure: toSafeProviderFailure(
                        rawFailure,
                        activeTurnSecret ? [activeTurnSecret] : undefined,
                      ),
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
        "GeminiAdapterV2.startTurn",
      )(function* (input) {
        if ((yield* Ref.get(sessionStopping)) || (yield* Ref.get(sessionClosed))) {
          return yield* new ProviderAdapter.ProviderAdapterSessionStoppedError({
            driver: GEMINI_DRIVER_KIND,
          });
        }
        if ((yield* Ref.get(activeTurnRef)) !== undefined) {
          return yield* new ProviderAdapter.ProviderAdapterTurnStartError({
            driver: GEMINI_DRIVER_KIND,
            threadId: input.threadId,
            providerThreadId: input.providerThread.id,
            runId: input.runId,
            cause: new Error("A Gemini API turn is already running in this session."),
          });
        }
        const providerTurnId = IdAllocator.derive.providerTurn({
          driver: GEMINI_DRIVER_KIND,
          nativeTurnId: `${input.providerThread.id}:${input.attemptId}`,
        });
        const interruptRequested = yield* Ref.make(false);
        let interruptedSync = false;
        const cancelInFlightRef = yield* Ref.make<(() => void) | undefined>(undefined);
        const fiberRef = yield* Ref.make<Fiber.Fiber<void, never> | undefined>(undefined);
        const activeState: ActiveTurnState = {
          providerThreadId: input.providerThread.id,
          providerTurnId,
          runId: input.runId,
          attemptId: input.attemptId,
          interruptRequested,
          isInterruptedSync: () => interruptedSync,
          markInterruptedSync: () => {
            interruptedSync = true;
          },
          cancelInFlightRef,
          fiberRef,
        };
        yield* Ref.set(activeTurnRef, activeState);

        const fiber = yield* Effect.forkDetach(runTurnLoop(input, providerTurnId, activeState));
        yield* Ref.set(fiberRef, fiber);
      });

      return {
        instanceId: context.instanceId,
        driver: GEMINI_DRIVER_KIND,
        providerSessionId: openInput.providerSessionId,
        providerSession,
        canResumeAfterRestart: false,
        backgroundTasksEndWithProcess: true,
        events: Stream.fromQueue(eventQueue),
        getModelContextWindow: (selection: ModelSelection) =>
          getGeminiModelProfile(selection.model)?.contextWindowTokens,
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
              driver: GEMINI_DRIVER_KIND,
              providerThreadId: input.providerThread.id,
            }),
          ),
        interruptTurn,
        respondToRuntimeRequest,
        readThreadSnapshot: (input) =>
          Effect.fail(
            new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
              driver: GEMINI_DRIVER_KIND,
              providerThreadId: input.providerThread.id,
              cause: new Error("Gemini API stateless sessions do not support readThreadSnapshot."),
            }),
          ),
        rollbackThread,
        forkThread,
      };
    }),
  };
});
