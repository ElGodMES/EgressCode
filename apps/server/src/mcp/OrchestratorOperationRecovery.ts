import {
  CommandId,
  latestProviderTurnForAttempt,
  MessageId,
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  ORCHESTRATOR_MCP_MAX_WAIT_TIMEOUT_MS,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  OrchestratorMcpDelegateTaskResult,
  OrchestratorMcpFailure,
  OrchestratorMcpThreadReadResult,
  type ProjectId,
  ProviderRequestKind,
  ThreadId,
} from "@egresscode/contracts";
import * as Clock from "effect/Clock";
import * as Cause from "effect/Cause";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type {
  ProjectionRecordField,
  ProjectionRecordFilter,
} from "../orchestration-v2/ProjectionStore.ts";
import * as ExecutionTelemetryMonitor from "../orchestration-v2/ExecutionTelemetryMonitor.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import {
  clientModeCeiling,
  type McpInvocationScope,
  requireThreadScope,
} from "./McpInvocationContext.ts";
import { isLeafInspectorTask } from "./delegatedTaskModes.ts";
import { isLiveCallerShell } from "./threadAccess.ts";

const FULL_HEX_SHA_RE = /^[0-9a-f]{40}$/i;
export const REVIEWER_HANDOFF_DIFF_MAX_BYTES = 10_240;
export const INDEPENDENT_REVIEWER_THREAD_READ_DENIED =
  "Independent Reviewer threads cannot read sibling or Coder threads via ec_thread_read (zero-chat-context isolation policy). Use ec_checklist, ec_diff, and ec_verify instead.";

export function isFullHexSha(value: string | null | undefined): value is string {
  return value !== undefined && value !== null && FULL_HEX_SHA_RE.test(value.trim());
}

const MIN_CONFIGURED_MAX_WAIT_TIMEOUT_MS = 1_000;
export function resolveMaxWaitTimeoutMs(env: NodeJS.ProcessEnv): number {
  const raw = env.ECCODE_MCP_MAX_WAIT_TIMEOUT_MS?.trim();
  if (raw === undefined || raw.length === 0 || !/^\d+$/.test(raw)) {
    return ORCHESTRATOR_MCP_MAX_WAIT_TIMEOUT_MS;
  }
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= MIN_CONFIGURED_MAX_WAIT_TIMEOUT_MS
    ? parsed
    : ORCHESTRATOR_MCP_MAX_WAIT_TIMEOUT_MS;
}

export const DEFAULT_SECRET_REQUEST_TIMEOUT_MS = 10 * 60 * 1_000;
export const MAX_SECRET_REQUEST_TIMEOUT_MS = 60 * 60 * 1_000;
export const TASK_WAKE_EVENTS = [
  { thread: "parent", eventType: "subagent.updated" },
  { thread: "child", eventType: "run.updated" },
  { thread: "child", eventType: "subagent.updated" },
  { thread: "child", eventType: "provider-thread.updated" },
  { thread: "child", eventType: "runtime-request.updated" },
] as const;
export const SECRET_REQUEST_POLL_INTERVAL_MS = 500;
export const DEFAULT_THREAD_LIST_LIMIT = 10;
export const DEFAULT_THREAD_READ_LIMIT = 10;
export const DEFAULT_THREAD_RUN_LIMIT = 10;
export const DEFAULT_THREAD_ITEM_MAX_CHARS = 500;
export const THREAD_PULL_REQUEST_PREVIEW_LIMIT = 5;
// Claude Code saves MCP results over ~25k tokens to a file instead of showing them. Bytes, not
// chars: CJK text runs near one token per char, which a char budget lets through at 30k tokens.
export const THREAD_READ_RESULT_MAX_BYTES = 30_000;
export const WAIT_DELIVERED_RESULT_NOTE =
  '[Result already returned by delegate_task (mode: "wait"). Use that summary directly instead of calling task_status.]';

export type McpOptionalOperationCategory =
  | "review_checkout"
  | "settings_read"
  | "host_environment"
  | "team_context"
  | "team_checklist"
  | "thread_read"
  | "project_read"
  | "git_read"
  | "checkpoint_read"
  | "commit_verification"
  | "root_context";

export type McpOptionalOperationStatus = "absent" | "degraded_error";

export interface StructuredMcpOperationError {
  readonly operation: string;
  readonly category: McpOptionalOperationCategory;
  readonly status: "degraded_error";
  readonly errorTag: string;
  readonly summary: string;
  readonly remediation: string;
  readonly optionalAbsent: false;
}

export interface RecoverOptionalMcpOperationOptions {
  readonly operation: string;
  readonly category: McpOptionalOperationCategory;
  readonly remediation: string;
  readonly expectedAbsent?: ((error: unknown) => boolean) | undefined;
  readonly onDegraded?: ((payload: StructuredMcpOperationError) => void) | undefined;
}

const MAX_SANITIZED_MCP_SUMMARY_CHARS = 240;
const MCP_PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const MCP_AUTH_SCHEME_RE = /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const MCP_KNOWN_SECRET_TOKEN_RE =
  /\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,}|xox[baprs]-[A-Za-z0-9-]{8,}|AIza[0-9A-Za-z_-]{16,}|AKIA[0-9A-Z]{16}|ec_[A-Za-z0-9_-]{12,})\b/g;
const MCP_KEY_VALUE_SECRET_RE =
  /("?)\b(token|secret|password|passwd|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key|authorization|cookie)\b\1(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;'"&}]+)/gi;
const MCP_CONTROL_WHITESPACE_RE = /[\r\n\t\u0000-\u001F\u007F]+/g;

// Only fixed allowlisted diagnostic tags may enter spans or warning logs; never echo arbitrary error text.
const ALLOWLISTED_MCP_ERROR_TAGS: ReadonlySet<string> = new Set([
  "NoSuchElementError",
  "NoSuchElementException",
  "TimeoutException",
  "UnknownException",
  "ParseError",
  "SchemaError",
  "SystemError",
  "BadArgument",
  "NotFound",
  "PermissionDenied",
  "AlreadyExists",
  "Busy",
  "InvalidData",
  "TimedOut",
  "WouldBlock",
  "NotSupported",
  "UnexpectedEof",
  "WriteZero",
  "Interrupted",
  "Refused",
  "Reset",
  "Unavailable",
  "OrchestratorMcpFailure",
  "ThreadManagementError",
  "ThreadManagementThreadNotFoundError",
  "ThreadManagementRunNotFoundError",
  "ProjectServiceError",
  "GitVcsError",
  "GitCommandError",
  "SqlError",
  "HttpClientError",
  "RequestError",
  "ResponseError",
]);

const ALLOWLISTED_JS_ERROR_NAMES: ReadonlySet<string> = new Set([
  "Error",
  "TypeError",
  "RangeError",
  "SyntaxError",
  "ReferenceError",
  "URIError",
  "EvalError",
  "AggregateError",
  "AbortError",
  "DOMException",
]);

const ALLOWLISTED_POSIX_ERRNO_CODES: ReadonlySet<string> = new Set([
  "ENOENT",
  "EACCES",
  "EPERM",
  "EEXIST",
  "EISDIR",
  "ENOTDIR",
  "EMFILE",
  "ENOSPC",
  "ETIMEDOUT",
  "ECONNREFUSED",
  "ECONNRESET",
  "EPIPE",
  "EBUSY",
  "EINVAL",
  "EIO",
  "ENETUNREACH",
  "EHOSTUNREACH",
]);

export function sanitizeMcpText(raw: string, maxChars = MAX_SANITIZED_MCP_SUMMARY_CHARS): string {
  const redacted = raw
    .replace(MCP_PEM_PRIVATE_KEY_RE, "[redacted-private-key]")
    .replace(MCP_AUTH_SCHEME_RE, "$1 [redacted]")
    .replace(MCP_KNOWN_SECRET_TOKEN_RE, "[redacted]")
    .replace(MCP_KEY_VALUE_SECRET_RE, "$1$2$1$3[redacted]")
    .replace(MCP_CONTROL_WHITESPACE_RE, " ")
    .trim();
  if (redacted.length <= maxChars) return redacted;
  return `${redacted.slice(0, Math.max(0, maxChars - 3)).trimEnd()}...`;
}

function extractMcpErrorTag(error: unknown): string {
  if (isOrchestratorMcpFailure(error)) {
    return "OrchestratorMcpFailure";
  }
  if (Predicate.isObject(error)) {
    const record = error as Record<string, unknown>;
    if (typeof record._tag === "string" && ALLOWLISTED_MCP_ERROR_TAGS.has(record._tag)) {
      return record._tag;
    }
    if (typeof record.reason === "string" && ALLOWLISTED_MCP_ERROR_TAGS.has(record.reason)) {
      return record.reason;
    }
    if (Predicate.isObject(record.reason)) {
      const nestedTag = (record.reason as Record<string, unknown>)._tag;
      if (typeof nestedTag === "string" && ALLOWLISTED_MCP_ERROR_TAGS.has(nestedTag)) {
        return nestedTag;
      }
    }
    if (typeof record.code === "string" && ALLOWLISTED_POSIX_ERRNO_CODES.has(record.code)) {
      return `SystemError:${record.code}`;
    }
  }
  if (error instanceof Error) {
    return ALLOWLISTED_JS_ERROR_NAMES.has(error.name) ? error.name : "Error";
  }
  return typeof error === "string" ? "StringError" : "UnknownError";
}

function isExpectedOptionalAbsence(error: unknown): boolean {
  if (!Predicate.isObject(error)) return false;
  const record = error as Record<string, unknown>;
  const tag = typeof record._tag === "string" ? record._tag : undefined;
  if (
    tag === "NoSuchElementError" ||
    tag === "NoSuchElementException" ||
    tag === "NotFound" ||
    tag === "EntityNotFound" ||
    tag === "ThreadManagementThreadNotFoundError" ||
    tag === "ThreadManagementRunNotFoundError"
  ) {
    return true;
  }
  if (tag === "OrchestratorMcpFailure") {
    const code = record.code;
    if (code === "task_not_found" || code === "thread_not_found" || code === "run_not_found") {
      return true;
    }
  }
  if (record.code === "ENOENT") return true;
  const reason = record.reason;
  if (reason === "NotFound") return true;
  if (Predicate.isObject(reason) && (reason as Record<string, unknown>)._tag === "NotFound") {
    return true;
  }
  return false;
}

function buildStructuredMcpOperationError(input: {
  readonly operation: string;
  readonly category: McpOptionalOperationCategory;
  readonly remediation: string;
  readonly cause: Cause.Cause<unknown>;
}): StructuredMcpOperationError {
  const squashed = Cause.squash(input.cause);
  const classifiedTag = extractMcpErrorTag(squashed);
  const errorTag =
    classifiedTag === "UnknownError" && Cause.hasDies(input.cause) && !Cause.hasFails(input.cause)
      ? "Defect"
      : classifiedTag;
  const summary = `${errorTag} during ${input.operation} (${input.category})`;
  return {
    operation: input.operation,
    category: input.category,
    status: "degraded_error",
    errorTag,
    summary,
    remediation: sanitizeMcpText(input.remediation, 200),
    optionalAbsent: false,
  };
}

function observeNonInterruptOptionalCause(
  options: RecoverOptionalMcpOperationOptions,
  cause: Cause.Cause<unknown>,
): Effect.Effect<void> {
  if (Cause.hasInterrupts(cause)) return Effect.void;
  const squashed = Cause.squash(cause);
  const absent = options.expectedAbsent?.(squashed) ?? isExpectedOptionalAbsence(squashed);
  if (absent) {
    return Effect.annotateCurrentSpan({
      "mcp.operation.name": options.operation,
      "mcp.operation.category": options.category,
      "mcp.operation.status": "absent" satisfies McpOptionalOperationStatus,
    });
  }
  const payload = buildStructuredMcpOperationError({
    operation: options.operation,
    category: options.category,
    remediation: options.remediation,
    cause,
  });
  options.onDegraded?.(payload);
  return Effect.annotateCurrentSpan({
    "mcp.operation.name": options.operation,
    "mcp.operation.category": options.category,
    "mcp.operation.status": payload.status,
    "mcp.operation.error_tag": payload.errorTag,
  }).pipe(
    Effect.andThen(Effect.logWarning("orchestrator-mcp.optional-operation.degraded", payload)),
  );
}

/**
 * Recovers non-interrupt failures on an optional MCP sub-operation while
 * preserving fiber interruption, annotating the active span, and logging a
 * sanitized structured payload for unexpected errors.
 */
export function recoverOptionalMcpOperation(options: RecoverOptionalMcpOperationOptions) {
  return <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A | undefined, never, R> =>
    effect.pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterrupts(cause)
          ? Effect.failCause(cause as Cause.Cause<never>)
          : observeNonInterruptOptionalCause(options, cause).pipe(Effect.as(undefined)),
      ),
    );
}

export function recoverOptionalMcpOperationWithFallback<F>(
  options: RecoverOptionalMcpOperationOptions,
  fallback: (cause: Cause.Cause<unknown>) => F,
) {
  return <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A | F, never, R> =>
    effect.pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterrupts(cause)
          ? Effect.failCause(cause as Cause.Cause<never>)
          : observeNonInterruptOptionalCause(options, cause).pipe(
              Effect.map(() => fallback(cause)),
            ),
      ),
    );
}

export const countActiveLeafInspectorChildren = (
  subagents: ReadonlyArray<{
    readonly origin: string;
    readonly childThreadId: string | null;
    readonly assignedRole?: OrchestrationV2Subagent["assignedRole"];
    readonly prompt: string;
    readonly status: string;
  }>,
) =>
  subagents.filter(
    (task) =>
      task.origin === "app_owned" &&
      task.childThreadId !== null &&
      isLeafInspectorTask(task) &&
      task.status !== "completed" &&
      task.status !== "failed" &&
      task.status !== "cancelled" &&
      task.status !== "interrupted",
  ).length;

export const isThreadManagementError = Schema.is(ThreadManagementService.ThreadManagementError);

export function rejectReviewerWorktreeIsolation() {
  return failure(
    "invalid_request",
    'Independent Reviewer delegation inspects the target checkout directly and cannot use isolation "worktree". Omit isolation or use "shared".',
  );
}

export function failure(
  code: OrchestratorMcpFailure["code"],
  message: string,
): OrchestratorMcpFailure {
  return new OrchestratorMcpFailure({ code, message });
}

const WORKSPACE_PREPARATION_INPUT = "Preparing workspace";

export function isVerifiedUnstartedPreReleaseFailure(
  child: {
    readonly runs: ReadonlyArray<
      Pick<OrchestrationV2Run, "status" | "startedAt" | "workspacePreparation">
    >;
  },
  extra: {
    readonly providerTurns: ReadonlyArray<OrchestrationV2ProviderTurn>;
    readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
  },
  options: { readonly requirePrepEvidence: boolean },
): boolean {
  if (!Array.isArray(extra.providerTurns) || !Array.isArray(extra.turnItems)) return false;
  if (extra.providerTurns.length > 0) return false;
  if (
    !child.runs.every(
      (run) => (run.status === "failed" || run.status === "cancelled") && run.startedAt === null,
    )
  ) {
    return false;
  }
  const hasPostPrepActivity = extra.turnItems.some(
    (item) =>
      item.type === "file_change" ||
      item.type === "dynamic_tool" ||
      (item.type === "command_execution" &&
        (item.input !== WORKSPACE_PREPARATION_INPUT || item.status === "completed")),
  );
  if (hasPostPrepActivity) return false;
  if (!options.requirePrepEvidence) return true;
  if (child.runs.length === 0) return false;
  const hasPrepError = extra.turnItems.some(
    (item) =>
      item.type === "error" &&
      item.failure.code === ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  );
  return hasPrepError || child.runs.every((run) => run.workspacePreparation !== undefined);
}

export function threadManagementFailure(error: unknown): OrchestratorMcpFailure {
  if (!isThreadManagementError(error)) return failure("orchestration_error", errorMessage(error));
  switch (error._tag) {
    case "ThreadManagementThreadNotFoundError":
      return failure("thread_not_found", error.message);
    case "ThreadManagementRunNotFoundError":
      return failure("run_not_found", error.message);
    case "ThreadManagementThreadArchivedError":
    case "ThreadManagementWorktreeRestoreError":
      return failure("thread_not_sendable", error.message);
    case "ThreadManagementNoSteerableRunError":
      return failure(
        "thread_not_sendable",
        `${error.message} Send with mode: "auto" or "queue" to start a new turn there.`,
      );
    case "ThreadManagementThreadNotInterruptibleError":
      return failure("thread_not_interruptible", error.message);
    case "ThreadManagementProjectionLoadError":
    case "ThreadManagementProjectThreadsListError":
    case "ThreadManagementDurableRunProjectionError":
      return failure("orchestration_error", error.message);
    case "ThreadManagementProviderInstanceDisabledError":
      return failure("invalid_request", error.message);
  }
}

// Without a reason, a Stop reads as the user's (see RunExecutionService.USER_STOP_REASON).
export function agentStopReason(reason: string | undefined): string {
  return reason === undefined ? "Stopped by an agent" : `Stopped by an agent: ${reason}`;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export const isApprovalRequestKind = Schema.is(ProviderRequestKind);
export const isOrchestratorMcpFailure = Schema.is(OrchestratorMcpFailure);
export const isDelegateTaskResult = Schema.is(OrchestratorMcpDelegateTaskResult);
export const isThreadReadResult = Schema.is(OrchestratorMcpThreadReadResult);

export function stablePart(value: string): string {
  return encodeURIComponent(value);
}

export function stableCommandId(input: {
  readonly scope: McpInvocationScope;
  readonly requestKey: string;
  readonly operation: string;
  readonly index?: number;
}): CommandId {
  return CommandId.make(
    [
      "command",
      "mcp",
      stablePart(input.scope.requestNamespace),
      stablePart(input.operation),
      stablePart(input.requestKey),
      ...(input.index === undefined ? [] : [String(input.index)]),
    ].join(":"),
  );
}

export function stableThreadId(input: {
  readonly scope: McpInvocationScope;
  readonly requestKey: string;
  readonly index: number;
}): ThreadId {
  return ThreadId.make(
    [
      "thread",
      "mcp",
      stablePart(input.scope.requestNamespace),
      stablePart(input.requestKey),
      String(input.index),
    ].join(":"),
  );
}

export function stableMessageId(input: {
  readonly scope: McpInvocationScope;
  readonly requestKey: string;
  readonly index: number;
}): MessageId {
  return MessageId.make(
    [
      "message",
      "mcp",
      stablePart(input.scope.requestNamespace),
      stablePart(input.requestKey),
      String(input.index),
    ].join(":"),
  );
}

export function stableOperationMessageId(input: {
  readonly scope: McpInvocationScope;
  readonly requestKey: string;
  readonly operation: string;
}): MessageId {
  return MessageId.make(
    [
      "message",
      "mcp",
      stablePart(input.scope.requestNamespace),
      stablePart(input.operation),
      stablePart(input.requestKey),
    ].join(":"),
  );
}

export const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");
export const linkedReadBytes = (value: unknown) => {
  const json = JSON.stringify(value);
  return Buffer.byteLength(json) + jsonBytes(json);
};
// Includes the JSON-RPC envelope, MCP content block, and page cursor.
export const LINKED_READ_PAYLOAD_BYTES = THREAD_READ_RESULT_MAX_BYTES - 256;

export function safeDateTimeMillis(value: DateTime.Utc | null | undefined): number | undefined {
  if (value === null || value === undefined) return undefined;
  try {
    return DateTime.toEpochMillis(value);
  } catch {
    return undefined;
  }
}

export function longestFitting(
  low: number,
  high: number,
  fits: (length: number) => boolean,
): number {
  let best = low - 1;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    if (fits(mid)) {
      best = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best;
}

export function runExecutedModel(
  projection: Pick<OrchestrationV2ThreadProjection, "providerTurns">,
  run: Pick<OrchestrationV2Run, "activeAttemptId"> | undefined,
): string | null {
  return run === undefined
    ? null
    : (latestProviderTurnForAttempt(projection.providerTurns, run.activeAttemptId)?.model ?? null);
}

export function delegationBudgetReadFailure(error: unknown): OrchestratorMcpFailure {
  return failure(
    "orchestration_error",
    `Unable to verify the delegation budget. Retry delegate_task after the underlying data is readable. ${errorMessage(error)}`,
  );
}

export const quoteChecklistItemId = (itemId: string) => JSON.stringify(itemId);

export function requireCapability(
  scope: McpInvocationScope,
): Effect.Effect<void, OrchestratorMcpFailure> {
  return scope.capabilities.has("orchestration")
    ? Effect.void
    : Effect.fail(
        failure(
          "capability_denied",
          "This MCP credential does not grant orchestration capabilities.",
        ),
      );
}

export interface OrchestratorTelemetryHelpers {
  readonly recordMcpToolTelemetry: (
    scopeKey: string,
    toolName: string,
    agentId?: string,
  ) => Effect.Effect<void>;
  readonly recordDelegationCommTelemetry: (
    scopeKey: string,
    bytes: number,
    options?: {
      readonly agentId?: string | undefined;
      readonly contextInjectionBytes?: number | undefined;
    },
  ) => Effect.Effect<void>;
  readonly recordRecoveryTelemetry: (
    scopeKey: string,
    reason: string,
    agentId?: string,
  ) => Effect.Effect<void>;
  readonly observeRpcOperation: <A, E, R>(
    operation: string,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
}

export const makeOrchestratorTelemetry = Effect.gen(function* () {
  const layerTelemetryMonitor = yield* Effect.serviceOption(
    ExecutionTelemetryMonitor.ExecutionTelemetryMonitor,
  );
  const resolveTelemetryMonitor = Effect.gen(function* () {
    const callMonitor = yield* Effect.serviceOption(
      ExecutionTelemetryMonitor.ExecutionTelemetryMonitor,
    );
    return Option.orElse(callMonitor, () => layerTelemetryMonitor);
  });
  const recordMcpToolTelemetry = (scopeKey: string, toolName: string, agentId?: string) =>
    resolveTelemetryMonitor.pipe(
      Effect.flatMap((monitorOption) =>
        Option.isSome(monitorOption)
          ? monitorOption.value.recordMcpToolCall({
              scopeKey,
              ...(agentId === undefined ? {} : { agentId }),
              toolName,
              count: 1,
            })
          : Effect.void,
      ),
      Effect.ignoreCause,
    );
  const recordDelegationCommTelemetry = (
    scopeKey: string,
    bytes: number,
    options?: {
      readonly agentId?: string | undefined;
      readonly contextInjectionBytes?: number | undefined;
    },
  ) =>
    resolveTelemetryMonitor.pipe(
      Effect.flatMap((monitorOption) => {
        if (Option.isNone(monitorOption)) return Effect.void;
        const monitor = monitorOption.value;
        return Effect.gen(function* () {
          if (bytes > 0) {
            yield* monitor.recordAgentCommunication({
              scopeKey,
              ...(options?.agentId === undefined ? {} : { agentId: options.agentId }),
              bytes,
            });
          }
          if (options?.contextInjectionBytes !== undefined && options.contextInjectionBytes > 0) {
            yield* monitor.recordContextInjection({
              scopeKey,
              ...(options?.agentId === undefined ? {} : { agentId: options.agentId }),
              bytes: options.contextInjectionBytes,
            });
          }
        });
      }),
      Effect.ignoreCause,
    );
  const recordRecoveryTelemetry = (scopeKey: string, reason: string, agentId?: string) =>
    resolveTelemetryMonitor.pipe(
      Effect.flatMap((monitorOption) =>
        Option.isSome(monitorOption)
          ? monitorOption.value.recordRecovery({
              scopeKey,
              ...(agentId === undefined ? {} : { agentId }),
              reason,
            })
          : Effect.void,
      ),
      Effect.ignoreCause,
    );
  const observeRpcOperation = Effect.fnUntraced(function* <A, E, R>(
    operation: string,
    effect: Effect.Effect<A, E, R>,
  ): Effect.fn.Return<A, E, R> {
    const startedAt = yield* Clock.currentTimeMillis;
    return yield* effect.pipe(
      Effect.tap((value) =>
        Effect.gen(function* () {
          const durationMs = Math.max(0, (yield* Clock.currentTimeMillis) - startedAt);
          const responseBytes = value === undefined ? 0 : jsonBytes(value);
          yield* Effect.annotateCurrentSpan({
            "ec.rpc.operation": operation,
            "ec.rpc.status": "ok",
            "ec.rpc.duration_ms": durationMs,
            "ec.rpc.response_bytes": responseBytes,
          });
        }),
      ),
      Effect.tapCause((cause) =>
        Effect.gen(function* () {
          const durationMs = Math.max(0, (yield* Clock.currentTimeMillis) - startedAt);
          const interrupted = Cause.hasInterruptsOnly(cause);
          const squashed = Cause.squash(cause);
          const errorCode = isOrchestratorMcpFailure(squashed)
            ? squashed.code
            : extractMcpErrorTag(squashed);
          yield* Effect.annotateCurrentSpan({
            "ec.rpc.operation": operation,
            "ec.rpc.status": interrupted ? "interrupted" : "error",
            "ec.rpc.error_code": errorCode,
            "ec.rpc.duration_ms": durationMs,
          });
        }),
      ),
    );
  });

  return {
    recordMcpToolTelemetry,
    recordDelegationCommTelemetry,
    recordRecoveryTelemetry,
    observeRpcOperation,
  } satisfies OrchestratorTelemetryHelpers;
});

export function createCallerAccessHelpers(deps: {
  readonly threadManagement: ThreadManagementService.ThreadManagementService["Service"];
  readonly projects?: ProjectService.ProjectService["Service"] | undefined;
  readonly random?: SecureRandom.SecureRandom["Service"] | undefined;
}) {
  const { threadManagement, projects, random } = deps;

  const requireProject = (projectId: ProjectId) =>
    projects === undefined
      ? Effect.fail(failure("orchestration_error", "Project service is unavailable."))
      : projects.getById(projectId).pipe(
          Effect.mapError((error) =>
            failure("orchestration_error", `Unable to read project ${projectId}: ${error.message}`),
          ),
          Effect.flatMap(
            Option.match({
              onNone: () =>
                Effect.fail(failure("invalid_request", `Project ${projectId} was not found.`)),
              onSome: Effect.succeed,
            }),
          ),
        );

  const loadThreadRecords = <K extends ProjectionRecordField>(
    threadId: ThreadId,
    fields: ReadonlyArray<K>,
    filter?: ProjectionRecordFilter,
  ) =>
    threadManagement
      .getThreadRecords(threadId, fields, filter)
      .pipe(
        Effect.mapError((error) =>
          failure(
            "orchestration_error",
            `Unable to read thread ${threadId}: ${errorMessage(error)}`,
          ),
        ),
      );

  const loadCallerRecords = <K extends "runs">(threadId: ThreadId, fields: ReadonlyArray<K>) =>
    loadThreadRecords(threadId, fields, {
      runStatuses: ThreadManagementService.ACTIVE_RUN_STATUSES,
    });

  const loadTasks = (
    threadId: ThreadId,
    subagentIds?: ReadonlyArray<OrchestrationV2Subagent["id"]>,
  ) =>
    loadThreadRecords(
      threadId,
      ["subagents"],
      subagentIds === undefined ? undefined : { subagentIds },
    ).pipe(Effect.map((records) => records.subagents));

  const loadCaller = Effect.fn("OrchestratorMcpService.loadCaller")(function* <K extends "runs">(
    scope: McpInvocationScope,
    fields: ReadonlyArray<K>,
  ) {
    yield* requireCapability(scope);
    if (scope.thread === undefined) {
      return {
        parent: undefined,
        limits: clientModeCeiling(scope.client),
      } as const;
    }
    const parent = yield* loadCallerRecords(scope.thread.threadId, fields);
    return {
      parent,
      limits: {
        runtimeMode: parent.thread.runtimeMode,
        interactionMode: parent.thread.interactionMode,
      },
    } as const;
  });

  const loadThreadCaller = Effect.fn("OrchestratorMcpService.loadThreadCaller")(function* (
    scope: McpInvocationScope,
    toolName: string,
  ) {
    yield* requireCapability(scope);
    const threadScope = yield* requireThreadScope(scope, toolName);
    const parent = yield* loadCallerRecords(threadScope.thread.threadId, ["runs"]);
    return { scope: threadScope, parent } as const;
  });

  const resolveProjectTarget = (
    parent: Pick<OrchestrationV2ThreadProjection, "thread"> | undefined,
    projectId: ProjectId | undefined,
    missingMessage = "Pass projectId: this MCP client is not running inside an Egress Code thread.",
  ) =>
    projectId !== undefined
      ? Effect.succeed(projectId)
      : parent !== undefined
        ? Effect.succeed(parent.thread.projectId)
        : Effect.fail(failure("target_required", missingMessage));

  const assertLiveCaller = Effect.fn("OrchestratorOperationRecovery.assertLiveCaller")(function* (
    scope: McpInvocationScope,
    parent: Pick<OrchestrationV2ThreadProjection, "thread" | "runs"> | undefined,
  ) {
    if (scope.thread === undefined || parent === undefined) return;
    const providerInstanceId = scope.thread.providerInstanceId;
    const notActive = failure(
      "parent_not_active",
      "The calling provider no longer owns an active thread run.",
    );
    const activeRun = ThreadManagementService.latestActiveRun(parent);
    if (parent.thread.archivedAt === null && activeRun === undefined) {
      const shell = yield* threadManagement
        .getThreadShell(parent.thread.id)
        .pipe(Effect.mapError(threadManagementFailure));
      if (!isLiveCallerShell(shell, providerInstanceId)) {
        return yield* notActive;
      }
      return;
    }
    if (
      parent.thread.archivedAt !== null ||
      activeRun === undefined ||
      activeRun.providerInstanceId !== providerInstanceId
    ) {
      return yield* notActive;
    }
  });

  const assertLiveCallerForOtherThread = (
    scope: McpInvocationScope,
    parent: Pick<OrchestrationV2ThreadProjection, "thread" | "runs"> | undefined,
    target: Pick<OrchestrationV2ThreadProjection, "thread">,
  ) =>
    scope.thread === undefined || parent === undefined || target.thread.id === parent.thread.id
      ? Effect.void
      : assertLiveCaller(scope, parent);

  const assertLiveCallerForOtherProject = (
    scope: McpInvocationScope,
    parent: Pick<OrchestrationV2ThreadProjection, "thread" | "runs"> | undefined,
    projectId: ProjectId,
  ) =>
    scope.thread === undefined || parent === undefined || projectId === parent.thread.projectId
      ? Effect.void
      : assertLiveCaller(scope, parent);

  const requestKey = (clientRequestId: string | undefined) =>
    clientRequestId !== undefined
      ? Effect.succeed(clientRequestId)
      : random === undefined
        ? Effect.fail(failure("orchestration_error", "Random generator is unavailable."))
        : random.uuidV4();

  return {
    requireProject,
    requireCapability,
    loadThreadRecords,
    loadCallerRecords,
    loadTasks,
    loadCaller,
    loadThreadCaller,
    resolveProjectTarget,
    assertLiveCaller,
    assertLiveCallerForOtherThread,
    assertLiveCallerForOtherProject,
    requestKey,
  } as const;
}

export { CommandId, MessageId, ThreadId };
