import type {
  OpenAIApiBudgetSettings,
  OpenAIGrantSnapshot,
  OpenAISharedBudgetSnapshot,
  ProviderInstanceId,
  ServerProviderUsageLimits,
  UsageReadError,
} from "@egresscode/contracts";
import type {
  ProviderUsageScan,
  ProviderUsageScanInput,
} from "@egresscode/provider-core/server/usage";
import type OpenAI from "openai";
import type { InputTokenCountParams } from "openai/resources/responses/input-tokens";
import type {
  Response as OpenAIResponse,
  ResponseCreateParamsBase,
  ResponseCreateParamsNonStreaming,
} from "openai/resources/responses/responses";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import type * as Stream from "effect/Stream";

import type { OpenAISettings } from "../settings.ts";
import { getOpenAIModelProfile, type OpenAIModelProfile } from "./catalog.ts";
import {
  calculateOpenAIReservationUpperBound,
  normalizeOpenAIUsage,
  OpenAIReservationCacheWriteTtl,
  snapshotOpenAIModelRates,
  type OpenAIRateSnapshot,
  type OpenAIUsageSource,
  type OpenAIUsageTokens,
  type OpenAIUsageTokensInput,
} from "./pricing.ts";
import {
  classifyOpenAISdkError,
  countOpenAIInputTokens,
  isProvenUnsentOpenAISdkError,
  OpenAISdkError,
} from "./sdk.ts";

export type OpenAIRequestId = string;

export { OpenAIReservationCacheWriteTtl };

export const OpenAIGateErrorCode = Schema.Literals([
  "budget_unconfigured_zero_cap",
  "spend_limit_exceeded",
  "concurrency_limit_exceeded",
  "max_output_tokens_exceeded",
  "context_window_exceeded",
  "unknown_model_pricing",
  "unsupported_service_tier",
  "unsupported_tool",
  "stale_policy",
  "invalid_request",
  "duplicate_reservation_conflict",
  "reservation_not_found",
  "accounting_unavailable",
]);
export type OpenAIGateErrorCode = typeof OpenAIGateErrorCode.Type;

export interface OpenAISpendSnapshot {
  readonly grant?: OpenAIGrantSnapshot;
  readonly sharedBudget?: OpenAISharedBudgetSnapshot;
  readonly scope: "application";
  readonly checkedAt: string;
  readonly periodStartAt: string;
  readonly periodEndAt: string;
  readonly periodStartMs: number;
  readonly periodEndMs: number;
  readonly anchorDay: number;
  readonly policyFingerprint: string;
  readonly monthlySpendLimitMicroUsd: number;
  readonly settledSpendMicroUsd: number;
  readonly activeReservedMicroUsd: number;
  readonly unresolvedHoldMicroUsd: number;
  readonly totalCommittedMicroUsd: number;
  readonly remainingMicroUsd: number;
  readonly activeConcurrentRequests: number;
  readonly maxConcurrentRequests: number;
  readonly maxOutputTokens: number;
  readonly unresolvedRequestCount: number;
  readonly blockedByZeroCap: boolean;
  readonly isLocalEstimateOnly: true;
}

export class OpenAIGateError extends Schema.TaggedError<
  OpenAIGateError,
  { readonly brand: unique symbol }
>()("OpenAIGateError", {
  code: OpenAIGateErrorCode,
  detail: Schema.String,
  snapshot: Schema.optional(Schema.Unknown),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }

  get spendSnapshot(): OpenAISpendSnapshot | undefined {
    return this.snapshot as OpenAISpendSnapshot | undefined;
  }
}

export interface OpenAIRequestAttribution {
  readonly ecProjectId?: string | null | undefined;
  readonly threadId?: string | null | undefined;
  readonly agentId?: string | null | undefined;
  readonly parentThreadId?: string | null | undefined;
  readonly runAttemptId?: string | null | undefined;
  readonly logicalStep?: number | null | undefined;
  readonly openaiOrganizationId?: string | null | undefined;
  readonly openaiProjectId?: string | null | undefined;
}

export interface OpenAIRequestQuote {
  readonly requirePromotionalOnly?: boolean | undefined;
  readonly requestId: OpenAIRequestId;
  readonly instanceId: ProviderInstanceId;
  readonly modelId: string;
  readonly countedInputTokens: number;
  readonly requestedMaxOutputTokens?: number | undefined;
  readonly worstCaseCacheWriteTtl?: OpenAIReservationCacheWriteTtl | undefined;
  readonly expectedPolicyFingerprint?: string | undefined;
  readonly attribution?: OpenAIRequestAttribution | undefined;
}

export type OpenAIReservationStatus = "reserved" | "settled" | "released" | "unresolved_hold";

export interface OpenAIReservation {
  readonly promotionalOnly?: boolean;
  readonly requestId: OpenAIRequestId;
  readonly reservedUpperBoundMicroUsd: number;
  readonly enforcedMaxOutputTokens: number;
  readonly countedInputTokens: number;
  readonly worstCaseCacheWriteTtl: OpenAIReservationCacheWriteTtl;
  readonly periodStartAt: string;
  readonly periodEndAt: string;
  readonly periodStartMs: number;
  readonly periodEndMs: number;
  readonly policyFingerprint: string;
  readonly rateSnapshot: OpenAIRateSnapshot;
  readonly status: OpenAIReservationStatus;
}

export type OpenAIUnresolvedHoldReason =
  | "missing_usage"
  | "interrupted"
  | "timeout"
  | "transport_error"
  | "stream_incomplete"
  | "server_restart"
  | "ambiguous_error";

export type OpenAISettlement =
  | {
      readonly kind: "released_unsent";
      readonly reason: string;
      readonly settledAtMs?: number | undefined;
    }
  | {
      readonly kind: "settled";
      readonly responseId: string;
      readonly usage: OpenAIUsageTokensInput;
      readonly settledAtMs?: number | undefined;
    }
  | {
      readonly kind: "unresolved_hold";
      readonly reason: OpenAIUnresolvedHoldReason;
      readonly responseId?: string | null | undefined;
      readonly observedUsage?: OpenAIUsageTokensInput | undefined;
      readonly detail?: string | undefined;
      readonly settledAtMs?: number | undefined;
    };

export interface OpenAIBudgetScope {
  readonly scope: "application";
  readonly nowMs?: number | undefined;
}

export interface OpenAIAttributionFilter {
  readonly ecProjectId?: string | undefined;
  readonly threadId?: string | undefined;
  readonly agentId?: string | undefined;
  readonly parentThreadId?: string | undefined;
  readonly providerInstanceId?: ProviderInstanceId | undefined;
  readonly sinceMs?: number | undefined;
  readonly untilMs?: number | undefined;
}

export interface OpenAIAttributionSummary {
  readonly ecProjectId: string | null;
  readonly threadId: string | null;
  readonly agentId: string | null;
  readonly parentThreadId: string | null;
  readonly providerInstanceId: ProviderInstanceId;
  readonly modelId: string;
  readonly inputTokens: number;
  readonly uncachedInputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly settledCostMicroUsd: number;
  readonly activeReservedMicroUsd: number;
  readonly unresolvedHoldMicroUsd: number;
  readonly settledRequestCount: number;
  readonly unresolvedRequestCount: number;
  readonly activeRequestCount: number;
}

export interface OpenAIAccountingService {
  readonly reserve: (
    request: OpenAIRequestQuote,
  ) => Effect.Effect<OpenAIReservation, OpenAIGateError>;
  readonly settle: (
    id: OpenAIRequestId,
    outcome: OpenAISettlement,
  ) => Effect.Effect<void, OpenAIGateError>;
  readonly snapshot: (
    scope?: OpenAIBudgetScope,
  ) => Effect.Effect<OpenAISpendSnapshot, OpenAIGateError>;
  /** Coalesced stream of committed application-wide spend snapshots. */
  readonly budgetChanges?: Stream.Stream<OpenAISpendSnapshot> | undefined;
  readonly scan: (
    input: ProviderUsageScanInput<OpenAISettings>,
  ) => Effect.Effect<readonly ProviderUsageScan[], UsageReadError>;
  readonly listAttribution: (
    filter?: OpenAIAttributionFilter,
  ) => Effect.Effect<readonly OpenAIAttributionSummary[], OpenAIGateError>;
}

export class OpenAIAccounting extends Context.Service<OpenAIAccounting, OpenAIAccountingService>()(
  "@egresscode/provider-openai/server/accounting/OpenAIAccounting",
) {}

export function areOpenAISpendSnapshotsEquivalent(
  left: OpenAISpendSnapshot,
  right: OpenAISpendSnapshot,
): boolean {
  return (
    left.scope === right.scope &&
    Equal.equals(left.grant, right.grant) &&
    Equal.equals(left.sharedBudget, right.sharedBudget) &&
    left.periodStartMs === right.periodStartMs &&
    left.periodEndMs === right.periodEndMs &&
    left.anchorDay === right.anchorDay &&
    left.policyFingerprint === right.policyFingerprint &&
    left.monthlySpendLimitMicroUsd === right.monthlySpendLimitMicroUsd &&
    left.settledSpendMicroUsd === right.settledSpendMicroUsd &&
    left.activeReservedMicroUsd === right.activeReservedMicroUsd &&
    left.unresolvedHoldMicroUsd === right.unresolvedHoldMicroUsd &&
    left.totalCommittedMicroUsd === right.totalCommittedMicroUsd &&
    left.remainingMicroUsd === right.remainingMicroUsd &&
    left.activeConcurrentRequests === right.activeConcurrentRequests &&
    left.maxConcurrentRequests === right.maxConcurrentRequests &&
    left.maxOutputTokens === right.maxOutputTokens &&
    left.unresolvedRequestCount === right.unresolvedRequestCount &&
    left.blockedByZeroCap === right.blockedByZeroCap
  );
}

export function formatOpenAIBudgetPolicyFingerprint(policy: OpenAIApiBudgetSettings): string {
  return JSON.stringify([
    policy.monthlySpendLimitMicroUsd,
    policy.billingPeriodAnchorDay,
    policy.maxConcurrentRequests,
    policy.maxOutputTokens,
    policy.promotionalOnly ?? false,
    policy.promotionalGrant ?? null,
  ]);
}

export function checkOpenAIGrant(
  grant: OpenAIGrantSnapshot | undefined,
  organizationId: string | null | undefined,
  upperBoundMicroUsd: number,
): OpenAIGateError | undefined {
  if (!grant?.promotionalOnly) return undefined;
  const detail =
    grant.status !== "active"
      ? `OpenAI promotional credit protection blocked this request. Grant status: ${grant.status}. Check your grant in Providers.`
      : !grant.noPaidBilling
        ? "Confirm that this organization has no purchased credits, paid billing or automatic recharge."
        : grant.organizationId !== organizationId
          ? "Set the OpenAI provider Organization ID to the organization with the confirmed grant."
          : upperBoundMicroUsd > grant.remainingMicroUsd
            ? "The confirmed OpenAI promotional balance cannot cover this request's maximum cost."
            : undefined;
  return detail ? new OpenAIGateError({ code: "spend_limit_exceeded", detail }) : undefined;
}

export function makeOpenAIRequestId(input: {
  readonly threadId: string;
  readonly runAttemptId: string;
  readonly logicalStep: number;
}): OpenAIRequestId {
  const step = Math.trunc(input.logicalStep);
  if (!Number.isInteger(step) || step < 0) {
    throw new RangeError(`Invalid OpenAI logicalStep: ${String(input.logicalStep)}`);
  }
  return `openai:${input.threadId.trim()}:${input.runAttemptId.trim()}:step:${step}`;
}

/**
 * Convert a local spend snapshot into sanitized ServerProviderUsageLimits for UI display.
 * Never invents a remote OpenAI grant or credit balance.
 */
export function toServerProviderUsageLimits(
  snapshot: OpenAISpendSnapshot,
): ServerProviderUsageLimits {
  const localBudget = {
    ...(snapshot.grant && { grant: snapshot.grant }),
    ...(snapshot.sharedBudget && { sharedBudget: snapshot.sharedBudget }),
    scope: snapshot.scope,
    periodStartAt: snapshot.periodStartAt,
    periodEndAt: snapshot.periodEndAt,
    anchorDay: snapshot.anchorDay,
    monthlySpendLimitMicroUsd: snapshot.monthlySpendLimitMicroUsd,
    settledSpendMicroUsd: snapshot.settledSpendMicroUsd,
    activeReservedMicroUsd: snapshot.activeReservedMicroUsd,
    unresolvedHoldMicroUsd: snapshot.unresolvedHoldMicroUsd,
    totalCommittedMicroUsd: snapshot.totalCommittedMicroUsd,
    remainingMicroUsd: snapshot.remainingMicroUsd,
    activeConcurrentRequests: snapshot.activeConcurrentRequests,
    maxConcurrentRequests: snapshot.maxConcurrentRequests,
    maxOutputTokens: snapshot.maxOutputTokens,
    unresolvedRequestCount: snapshot.unresolvedRequestCount,
    blockedByZeroCap: snapshot.blockedByZeroCap,
    isLocalEstimateOnly: true as const,
  };

  if (snapshot.monthlySpendLimitMicroUsd === 0) {
    return {
      checkedAt: snapshot.checkedAt,
      windows: [],
      zeroSpendCap: true,
      localBudget,
    };
  }

  const rawPercent = (snapshot.totalCommittedMicroUsd / snapshot.monthlySpendLimitMicroUsd) * 100;
  const usedPercent = Math.min(100, Math.max(0, Math.round(rawPercent * 100) / 100));
  return {
    checkedAt: snapshot.checkedAt,
    windows: [
      {
        id: "openai-local-monthly-spend",
        kind: "monthly",
        label: "Local monthly cap",
        usedPercent,
        resetsAt: snapshot.periodEndAt,
      },
    ],
    localBudget,
  };
}

/**
 * Build responses.inputTokens.count parameters matching the generation request's exact input,
 * instructions, tools, tool choice, reasoning, and text configuration.
 */
export function buildOpenAIInputTokenCountParams(
  params: ResponseCreateParamsBase,
): InputTokenCountParams {
  const countParams: InputTokenCountParams = {
    model: typeof params.model === "string" ? params.model : null,
  };
  if (params.input !== undefined) {
    countParams.input = params.input as Exclude<InputTokenCountParams["input"], undefined>;
  }
  if (params.instructions !== undefined) {
    countParams.instructions = params.instructions;
  }
  if (params.tools !== undefined) {
    countParams.tools = params.tools as Exclude<InputTokenCountParams["tools"], undefined>;
  }
  if (params.tool_choice !== undefined) {
    countParams.tool_choice = params.tool_choice as Exclude<
      InputTokenCountParams["tool_choice"],
      undefined
    >;
  }
  if (params.parallel_tool_calls !== undefined) {
    countParams.parallel_tool_calls = params.parallel_tool_calls;
  }
  if (params.reasoning !== undefined) {
    countParams.reasoning = params.reasoning;
  }
  if (params.text !== undefined) {
    countParams.text = params.text as Exclude<InputTokenCountParams["text"], undefined>;
  }
  if (params.previous_response_id !== undefined) {
    countParams.previous_response_id = params.previous_response_id;
  }
  if (params.conversation !== undefined) {
    countParams.conversation = params.conversation;
  }
  if (params.truncation !== undefined && params.truncation !== null) {
    countParams.truncation = params.truncation;
  }
  return countParams;
}

const MAX_INPUT_INSPECT_DEPTH = 32;
const MAX_INPUT_INSPECT_NODES = 10_000;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface InputInspectionResult {
  readonly has12hBreakpoint: boolean;
  readonly hasUnknownBreakpointTtl: boolean;
  readonly error: OpenAIGateError | null;
}

function inspectOpenAIInputGraph(input: unknown): InputInspectionResult {
  if (input === undefined || input === null || typeof input === "string") {
    return { has12hBreakpoint: false, hasUnknownBreakpointTtl: false, error: null };
  }
  if (!Array.isArray(input)) {
    return {
      has12hBreakpoint: false,
      hasUnknownBreakpointTtl: false,
      error: new OpenAIGateError({
        code: "invalid_request",
        detail: "OpenAI request input must be a string or an array of input items.",
      }),
    };
  }

  let has12hBreakpoint = false;
  let hasUnknownBreakpointTtl = false;
  let error: OpenAIGateError | null = null;
  let visitedNodes = 0;
  const ancestors = new Set<object>();

  const recordError = (nextError: OpenAIGateError) => {
    if (error === null) {
      error = nextError;
    }
  };

  const walk = (node: unknown, depth: number): void => {
    if (node === null || typeof node !== "object") return;
    if (depth > MAX_INPUT_INSPECT_DEPTH || ++visitedNodes > MAX_INPUT_INSPECT_NODES) {
      recordError(
        new OpenAIGateError({
          code: "invalid_request",
          detail: "OpenAI request input exceeds maximum supported nesting depth or size.",
        }),
      );
      return;
    }
    if (ancestors.has(node)) {
      recordError(
        new OpenAIGateError({
          code: "invalid_request",
          detail: "OpenAI request input must not contain circular references.",
        }),
      );
      return;
    }

    ancestors.add(node);
    try {
      if (Array.isArray(node)) {
        for (const entry of node) {
          walk(entry, depth + 1);
        }
        return;
      }

      const record = node as Record<string, unknown>;
      const itemType = record["type"];
      if (itemType === "additional_tools") {
        recordError(
          new OpenAIGateError({
            code: "unsupported_tool",
            detail:
              "OpenAI input item type 'additional_tools' is not supported by local spend gating.",
          }),
        );
      } else if (itemType === "compaction_trigger" || itemType === "configuration_update") {
        recordError(
          new OpenAIGateError({
            code: "invalid_request",
            detail: `OpenAI input item type '${itemType}' is not supported by local spend gating.`,
          }),
        );
      }

      if (Object.prototype.hasOwnProperty.call(record, "prompt_cache_breakpoint")) {
        const breakpoint = record["prompt_cache_breakpoint"];
        if (breakpoint !== undefined && breakpoint !== null) {
          if (!isPlainRecord(breakpoint)) {
            hasUnknownBreakpointTtl = true;
            recordError(
              new OpenAIGateError({
                code: "invalid_request",
                detail: "OpenAI prompt_cache_breakpoint must be an object.",
              }),
            );
          } else {
            if (breakpoint["mode"] !== "explicit") {
              recordError(
                new OpenAIGateError({
                  code: "invalid_request",
                  detail: `Unsupported OpenAI prompt_cache_breakpoint.mode '${String(breakpoint["mode"])}'.`,
                }),
              );
            }
            const ttl = breakpoint["ttl"];
            if (ttl === "12h") {
              has12hBreakpoint = true;
            } else if (ttl !== undefined && ttl !== "30m") {
              hasUnknownBreakpointTtl = true;
              recordError(
                new OpenAIGateError({
                  code: "invalid_request",
                  detail: `Unsupported OpenAI prompt_cache_breakpoint.ttl '${String(ttl)}'.`,
                }),
              );
            }
          }
        }
      }

      for (const value of Object.values(record)) {
        if (value !== null && typeof value === "object") {
          walk(value, depth + 1);
        }
      }
    } finally {
      ancestors.delete(node);
    }
  };

  walk(input, 0);
  return { has12hBreakpoint, hasUnknownBreakpointTtl, error };
}

function validateOpenAIFunctionTools(tools: unknown): OpenAIGateError | null {
  if (tools === undefined || tools === null) return null;
  if (!Array.isArray(tools)) {
    return new OpenAIGateError({
      code: "invalid_request",
      detail: "OpenAI tools must be an array of local function definitions.",
    });
  }
  for (const tool of tools) {
    if (!isPlainRecord(tool)) {
      return new OpenAIGateError({
        code: "invalid_request",
        detail: "Each OpenAI tool entry must be an object.",
      });
    }
    const toolType = tool["type"];
    if (typeof toolType !== "string" || toolType.trim().length === 0) {
      return new OpenAIGateError({
        code: "invalid_request",
        detail: "Each OpenAI tool entry must specify a valid type.",
      });
    }
    if (toolType !== "function") {
      return new OpenAIGateError({
        code: "unsupported_tool",
        detail: `OpenAI tool type '${toolType}' is not supported by local spend gating; only local 'function' tools are allowed.`,
      });
    }
    if (typeof tool["name"] !== "string" || tool["name"].trim().length === 0) {
      return new OpenAIGateError({
        code: "invalid_request",
        detail: "Each OpenAI function tool must specify a non-empty name.",
      });
    }
  }
  return null;
}

function validateOpenAIToolChoice(toolChoice: unknown): OpenAIGateError | null {
  if (toolChoice === undefined || toolChoice === null) return null;
  if (typeof toolChoice === "string") {
    if (toolChoice === "none" || toolChoice === "auto" || toolChoice === "required") {
      return null;
    }
    return new OpenAIGateError({
      code: "invalid_request",
      detail: `Unsupported OpenAI tool_choice '${toolChoice}'.`,
    });
  }
  if (!isPlainRecord(toolChoice)) {
    return new OpenAIGateError({
      code: "invalid_request",
      detail: "OpenAI tool_choice must be a string or tool choice object.",
    });
  }
  const choiceType = toolChoice["type"];
  if (choiceType === "function") {
    if (typeof toolChoice["name"] !== "string" || toolChoice["name"].trim().length === 0) {
      return new OpenAIGateError({
        code: "invalid_request",
        detail: "OpenAI function tool_choice must specify a non-empty name.",
      });
    }
    return null;
  }
  if (choiceType === "allowed_tools") {
    const mode = toolChoice["mode"];
    const tools = toolChoice["tools"];
    if ((mode !== "auto" && mode !== "required") || !Array.isArray(tools)) {
      return new OpenAIGateError({
        code: "invalid_request",
        detail:
          "OpenAI allowed_tools tool_choice must specify mode ('auto' | 'required') and a tools array.",
      });
    }
    for (const tool of tools) {
      if (!isPlainRecord(tool) || typeof tool["type"] !== "string") {
        return new OpenAIGateError({
          code: "invalid_request",
          detail: "Each OpenAI allowed_tools entry must specify a tool type.",
        });
      }
      if (tool["type"] !== "function") {
        return new OpenAIGateError({
          code: "unsupported_tool",
          detail: `OpenAI allowed_tools entry type '${tool["type"]}' is not supported; only local 'function' tools are allowed.`,
        });
      }
    }
    return null;
  }
  if (typeof choiceType === "string" && choiceType.trim().length > 0) {
    return new OpenAIGateError({
      code: "unsupported_tool",
      detail: `OpenAI tool_choice type '${choiceType}' is not supported; only local 'function' tools are allowed.`,
    });
  }
  return new OpenAIGateError({
    code: "invalid_request",
    detail: "OpenAI tool_choice object must specify a supported type.",
  });
}

function validateAndAnalyzeOpenAIGenerationParams(params: ResponseCreateParamsBase):
  | {
      readonly ok: true;
      readonly profile: OpenAIModelProfile;
      readonly worstCaseCacheWriteTtl: OpenAIReservationCacheWriteTtl;
    }
  | { readonly ok: false; readonly error: OpenAIGateError } {
  const modelId = typeof params.model === "string" ? params.model.trim() : "";
  const profile = getOpenAIModelProfile(modelId);
  if (!profile) {
    return {
      ok: false,
      error: new OpenAIGateError({
        code: "unknown_model_pricing",
        detail: `OpenAI model '${modelId || "<missing>"}' is not in the verified Standard pricing catalog.`,
      }),
    };
  }

  // Omitted service_tier defaults to project 'auto' on OpenAI, which can select paid premium tiers.
  // Reject explicit 'auto' and non-standard tiers; dispatch pins service_tier='default'.
  const serviceTier = params.service_tier;
  if (serviceTier !== undefined && serviceTier !== null && serviceTier !== "default") {
    return {
      ok: false,
      error: new OpenAIGateError({
        code: "unsupported_service_tier",
        detail: `OpenAI service tier '${String(serviceTier)}' is not supported; only Standard ('default') pricing is allowed.`,
      }),
    };
  }

  if (
    params.max_output_tokens !== undefined &&
    params.max_output_tokens !== null &&
    (!Number.isInteger(params.max_output_tokens) || params.max_output_tokens < 1)
  ) {
    return {
      ok: false,
      error: new OpenAIGateError({
        code: "invalid_request",
        detail: "max_output_tokens must be a positive integer.",
      }),
    };
  }

  const toolsError = validateOpenAIFunctionTools(params.tools);
  if (toolsError) return { ok: false, error: toolsError };

  const toolChoiceError = validateOpenAIToolChoice(params.tool_choice);
  if (toolChoiceError) return { ok: false, error: toolChoiceError };

  if (
    params.background === true ||
    (params.background_options !== undefined && params.background_options !== null)
  ) {
    return {
      ok: false,
      error: new OpenAIGateError({
        code: "invalid_request",
        detail: "OpenAI background execution is not supported by synchronous local spend gating.",
      }),
    };
  }

  if (params.context_management !== undefined && params.context_management !== null) {
    if (!Array.isArray(params.context_management) || params.context_management.length > 0) {
      return {
        ok: false,
        error: new OpenAIGateError({
          code: "invalid_request",
          detail: "OpenAI context_management is not supported by local spend gating.",
        }),
      };
    }
  }

  if (params.moderation !== undefined && params.moderation !== null) {
    return {
      ok: false,
      error: new OpenAIGateError({
        code: "invalid_request",
        detail: "OpenAI moderation controls are not supported by local spend gating.",
      }),
    };
  }

  if (params.prompt !== undefined && params.prompt !== null) {
    return {
      ok: false,
      error: new OpenAIGateError({
        code: "invalid_request",
        detail: "OpenAI saved prompt templates are not supported by local spend gating.",
      }),
    };
  }

  if (params.access_programs !== undefined && params.access_programs !== null) {
    if (
      !isPlainRecord(params.access_programs) ||
      (params.access_programs["cyber"] !== undefined &&
        params.access_programs["cyber"] !== "standard")
    ) {
      return {
        ok: false,
        error: new OpenAIGateError({
          code: "invalid_request",
          detail: "Non-standard OpenAI access_programs are not supported by local spend gating.",
        }),
      };
    }
  }

  if (
    params.previous_response_id !== undefined &&
    params.previous_response_id !== null &&
    params.conversation !== undefined &&
    params.conversation !== null
  ) {
    return {
      ok: false,
      error: new OpenAIGateError({
        code: "invalid_request",
        detail: "OpenAI previous_response_id cannot be combined with conversation.",
      }),
    };
  }

  if (
    params.truncation !== undefined &&
    params.truncation !== null &&
    params.truncation !== "auto" &&
    params.truncation !== "disabled"
  ) {
    return {
      ok: false,
      error: new OpenAIGateError({
        code: "invalid_request",
        detail: `Unsupported OpenAI truncation mode '${String(params.truncation)}'.`,
      }),
    };
  }

  let requestTtl: OpenAIReservationCacheWriteTtl = "30m";
  if (params.prompt_cache_options !== undefined && params.prompt_cache_options !== null) {
    if (!isPlainRecord(params.prompt_cache_options)) {
      return {
        ok: false,
        error: new OpenAIGateError({
          code: "invalid_request",
          detail: "OpenAI prompt_cache_options must be an object.",
        }),
      };
    }
    const mode = params.prompt_cache_options["mode"];
    if (mode !== undefined && mode !== "implicit" && mode !== "explicit") {
      return {
        ok: false,
        error: new OpenAIGateError({
          code: "invalid_request",
          detail: `Unsupported OpenAI prompt_cache_options.mode '${String(mode)}'.`,
        }),
      };
    }
    if (params.prompt_cache_options["prewarm"] === true) {
      return {
        ok: false,
        error: new OpenAIGateError({
          code: "invalid_request",
          detail:
            "OpenAI prompt_cache_options.prewarm is not supported by generation spend gating.",
        }),
      };
    }
    const ttl = params.prompt_cache_options["ttl"];
    if (ttl === "12h") {
      requestTtl = "12h";
    } else if (ttl !== undefined && ttl !== "30m") {
      return {
        ok: false,
        error: new OpenAIGateError({
          code: "invalid_request",
          detail: `Unsupported OpenAI prompt_cache_options.ttl '${String(ttl)}'.`,
        }),
      };
    }
  }

  const inputInspection = inspectOpenAIInputGraph(params.input);
  if (inputInspection.error) {
    return { ok: false, error: inputInspection.error };
  }

  const worstCaseCacheWriteTtl: OpenAIReservationCacheWriteTtl =
    requestTtl === "12h" || inputInspection.has12hBreakpoint ? "12h" : "30m";

  return { ok: true, profile, worstCaseCacheWriteTtl };
}

/**
 * Infer conservative worst-case cache write TTL for pre-dispatch reservation upper bounds.
 * Explicit and implicit modes both default to at least 30m, and any 12h request option or
 * nested input prompt_cache_breakpoint raises the bound to 12h.
 */
export function inferOpenAIWorstCaseCacheWriteTtl(
  params: ResponseCreateParamsBase,
): OpenAIReservationCacheWriteTtl {
  const options = params.prompt_cache_options as
    | { readonly mode?: string | undefined; readonly ttl?: string | undefined }
    | null
    | undefined;
  if (options?.ttl === "12h") return "12h";
  if (options?.ttl !== undefined && options.ttl !== "30m") return "12h";
  const inputInspection = inspectOpenAIInputGraph(params.input);
  if (inputInspection.has12hBreakpoint || inputInspection.hasUnknownBreakpointTtl) {
    return "12h";
  }
  return "30m";
}

function mapSdkErrorToHoldReason(error: OpenAISdkError): OpenAIUnresolvedHoldReason {
  if (error.kind === "aborted") return "interrupted";
  if (error.kind === "unreachable") return "transport_error";
  return "ambiguous_error";
}

export interface GatedOpenAIGenerationResult<A> {
  readonly value: A;
  readonly responseId: string | null;
  readonly usage: OpenAIUsageSource | null;
  readonly incomplete?: boolean | undefined;
}

export interface WithGatedOpenAIGenerationInput<P extends ResponseCreateParamsBase, A, E, R> {
  readonly client: OpenAI;
  readonly accounting: OpenAIAccountingService;
  readonly requestId: OpenAIRequestId;
  readonly instanceId: ProviderInstanceId;
  readonly params: P;
  readonly expectedPolicyFingerprint?: string | undefined;
  readonly attribution?: OpenAIRequestAttribution | undefined;
  readonly dispatch: (
    enforcedParams: P & {
      readonly max_output_tokens: number;
      readonly service_tier: "default";
    },
    reservation: OpenAIReservation,
  ) => Effect.Effect<GatedOpenAIGenerationResult<A>, E, R>;
}

/**
 * Reusable pre-dispatch gate and post-dispatch settlement wrapper for every Responses API
 * generation (including multi-step tool continuations and streaming turns).
 */
export const withGatedOpenAIGeneration = Effect.fn("OpenAIAccounting.withGatedGeneration")(
  function* <P extends ResponseCreateParamsBase, A, E, R>(
    input: WithGatedOpenAIGenerationInput<P, A, E, R>,
  ) {
    const validated = validateAndAnalyzeOpenAIGenerationParams(input.params);
    if (!validated.ok) {
      return yield* validated.error;
    }

    const { profile, worstCaseCacheWriteTtl } = validated;
    const rateSnapshot = snapshotOpenAIModelRates(profile);
    const requestedMaxOutputTokens =
      typeof input.params.max_output_tokens === "number"
        ? Math.min(input.params.max_output_tokens, profile.maxOutputTokens)
        : profile.maxOutputTokens;

    // Precheck zero/exhausted cap and concurrency before sending user content to inputTokens.count.
    const precheck = yield* input.accounting.snapshot({ scope: "application" });
    if (
      input.expectedPolicyFingerprint !== undefined &&
      input.expectedPolicyFingerprint !== precheck.policyFingerprint
    ) {
      return yield* new OpenAIGateError({
        code: "stale_policy",
        detail: "OpenAI API budget settings changed before dispatch. Refresh policy and retry.",
        snapshot: precheck,
      });
    }
    if (precheck.monthlySpendLimitMicroUsd === 0) {
      return yield* new OpenAIGateError({
        code: "budget_unconfigured_zero_cap",
        detail:
          "OpenAI API spending is blocked because the local monthly spend cap is $0.00. Configure a positive cap in Settings before generating.",
        snapshot: precheck,
      });
    }
    if (precheck.activeConcurrentRequests >= precheck.maxConcurrentRequests) {
      return yield* new OpenAIGateError({
        code: "concurrency_limit_exceeded",
        detail: `OpenAI API concurrency limit reached (${precheck.activeConcurrentRequests}/${precheck.maxConcurrentRequests} active requests).`,
        snapshot: precheck,
      });
    }
    const precheckMaxOutput = Math.min(
      requestedMaxOutputTokens,
      precheck.maxOutputTokens,
      profile.maxOutputTokens,
    );
    const minOutputOnlyBound = calculateOpenAIReservationUpperBound({
      rates: rateSnapshot,
      countedInputTokens: 0,
      maxOutputTokens: precheckMaxOutput,
      worstCaseCacheWriteTtl,
    }).totalMicroUsd;
    if (precheck.sharedBudget && !precheck.sharedBudget.available) {
      return yield* new OpenAIGateError({
        code: "accounting_unavailable",
        detail: "The shared OpenAI API budget is unavailable. Generation is blocked.",
      });
    }
    if (precheck.sharedBudget?.role === "member" && precheck.sharedBudget.remainingMicroUsd === 0) {
      return yield* new OpenAIGateError({
        code: "spend_limit_exceeded",
        detail: "The shared OpenAI API budget is exhausted or set to zero.",
      });
    }
    const organizationId = input.client.organization ?? null;
    const grantError =
      checkOpenAIGrant(precheck.grant, organizationId, minOutputOnlyBound) ??
      checkOpenAIGrant(precheck.sharedBudget?.grant, organizationId, minOutputOnlyBound);
    if (grantError) return yield* grantError;
    if (
      precheck.remainingMicroUsd === 0 ||
      precheck.totalCommittedMicroUsd + minOutputOnlyBound > precheck.monthlySpendLimitMicroUsd
    ) {
      return yield* new OpenAIGateError({
        code: "spend_limit_exceeded",
        detail:
          "OpenAI API local spend cap is exhausted or cannot cover the minimum output reservation.",
        snapshot: precheck,
      });
    }

    const countParams = buildOpenAIInputTokenCountParams(input.params);
    const countedInputTokens = yield* countOpenAIInputTokens(input.client, countParams);
    if (countedInputTokens > profile.contextWindowTokens) {
      return yield* new OpenAIGateError({
        code: "context_window_exceeded",
        detail: `Counted input tokens (${countedInputTokens}) exceed ${profile.id}'s context window (${profile.contextWindowTokens}).`,
      });
    }

    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const reservation = yield* input.accounting.reserve({
          requestId: input.requestId,
          instanceId: input.instanceId,
          modelId: profile.id,
          countedInputTokens,
          requestedMaxOutputTokens,
          worstCaseCacheWriteTtl,
          expectedPolicyFingerprint: input.expectedPolicyFingerprint ?? precheck.policyFingerprint,
          requirePromotionalOnly: precheck.sharedBudget?.grant?.promotionalOnly === true,
          attribution: {
            ...input.attribution,
            openaiOrganizationId: organizationId,
            openaiProjectId: input.client.project ?? null,
          },
        });

        const enforcedMaxOutputTokens = Math.min(
          reservation.enforcedMaxOutputTokens,
          profile.maxOutputTokens,
        );
        const enforcedParams = {
          ...input.params,
          max_output_tokens: enforcedMaxOutputTokens,
          service_tier: "default",
        } as P & {
          readonly max_output_tokens: number;
          readonly service_tier: "default";
        };

        let dispatched = false;
        let settled = false;

        const settleSafely = (outcome: OpenAISettlement) =>
          settled
            ? Effect.void
            : input.accounting.settle(reservation.requestId, outcome).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    settled = true;
                  }),
                ),
                Effect.catchCause((cause) =>
                  Effect.logWarning(
                    "OpenAI accounting settlement failed; reservation remains conservatively guarded until recovery or restart.",
                    { requestId: reservation.requestId, outcomeKind: outcome.kind, cause },
                  ),
                ),
              );

        const dispatchExit = yield* Effect.exit(
          restore(
            Effect.suspend(() => {
              dispatched = true;
              return input.dispatch(enforcedParams, reservation);
            }),
          ),
        );

        if (Exit.isSuccess(dispatchExit)) {
          const output = dispatchExit.value;
          const responseId = output.responseId?.trim() || null;
          const normalizedUsage = normalizeOpenAIUsage(output.usage, {
            unattributedCacheWriteTtl: reservation.worstCaseCacheWriteTtl,
          });
          if (!output.incomplete && responseId !== null && normalizedUsage !== null) {
            const primarySettleExit = yield* Effect.exit(
              input.accounting.settle(reservation.requestId, {
                kind: "settled",
                responseId,
                usage: normalizedUsage,
              }),
            );
            if (Exit.isSuccess(primarySettleExit)) {
              settled = true;
              return { result: output.value, reservation, settled: true, usage: normalizedUsage };
            }
            yield* Effect.logWarning(
              "Primary OpenAI settlement failed after dispatch; falling back to conservative hold to release slot without resending.",
              { requestId: reservation.requestId, cause: primarySettleExit.cause },
            );
            yield* settleSafely({
              kind: "unresolved_hold",
              reason: "ambiguous_error",
              responseId,
              observedUsage: normalizedUsage,
              detail:
                "Primary OpenAI settlement failed after dispatch; held conservatively to release concurrency slot.",
            });
            return { result: output.value, reservation, settled: false, usage: normalizedUsage };
          }
          yield* settleSafely({
            kind: "unresolved_hold",
            reason: output.incomplete ? "stream_incomplete" : "missing_usage",
            responseId,
            ...(normalizedUsage ? { observedUsage: normalizedUsage } : {}),
            detail: output.incomplete
              ? "OpenAI response completed in an incomplete state without final usage confirmation."
              : "OpenAI response completed without usable token usage metadata.",
          });
          return { result: output.value, reservation, settled: false, usage: normalizedUsage };
        }

        if (!dispatched) {
          yield* settleSafely({
            kind: "released_unsent",
            reason: "interrupted_before_dispatch",
          });
          return yield* Effect.failCause(dispatchExit.cause);
        }

        if (Cause.hasInterruptsOnly(dispatchExit.cause)) {
          yield* settleSafely({
            kind: "unresolved_hold",
            reason: "interrupted",
            detail: "OpenAI generation was interrupted after dispatch started.",
          });
          return yield* Effect.failCause(dispatchExit.cause);
        }

        const failure = Cause.findErrorOption(dispatchExit.cause);
        if (failure._tag === "Some") {
          const classified = classifyOpenAISdkError(failure.value);
          if (isProvenUnsentOpenAISdkError(classified)) {
            yield* settleSafely({
              kind: "released_unsent",
              reason: classified.code ?? classified.kind,
            });
          } else {
            yield* settleSafely({
              kind: "unresolved_hold",
              reason: mapSdkErrorToHoldReason(classified),
              detail: classified.detail,
            });
          }
        } else {
          yield* settleSafely({
            kind: "unresolved_hold",
            reason: "ambiguous_error",
            detail: "OpenAI generation exited with an unexpected defect after dispatch.",
          });
        }

        return yield* Effect.failCause(dispatchExit.cause);
      }),
    );
  },
);

/**
 * Convenience non-streaming gated execution helper built on the official OpenAI SDK.
 */
export const executeGatedOpenAIResponse = (input: {
  readonly client: OpenAI;
  readonly accounting: OpenAIAccountingService;
  readonly requestId: OpenAIRequestId;
  readonly instanceId: ProviderInstanceId;
  readonly params: ResponseCreateParamsNonStreaming;
  readonly expectedPolicyFingerprint?: string | undefined;
  readonly attribution?: OpenAIRequestAttribution | undefined;
}): Effect.Effect<
  {
    readonly response: OpenAIResponse;
    readonly reservation: OpenAIReservation;
    readonly settled: boolean;
    readonly usage: OpenAIUsageTokens | null;
  },
  OpenAIGateError | OpenAISdkError
> =>
  withGatedOpenAIGeneration({
    client: input.client,
    accounting: input.accounting,
    requestId: input.requestId,
    instanceId: input.instanceId,
    params: input.params,
    expectedPolicyFingerprint: input.expectedPolicyFingerprint,
    attribution: input.attribution,
    dispatch: (enforcedParams) =>
      Effect.tryPromise({
        try: (signal) =>
          input.client.responses.create({ ...enforcedParams, stream: false }, { signal }),
        catch: classifyOpenAISdkError,
      }).pipe(
        Effect.map((response) => ({
          value: response,
          responseId: typeof response.id === "string" ? response.id : null,
          usage: response.usage ?? null,
        })),
      ),
  }).pipe(
    Effect.map(({ result, reservation, settled, usage }) => ({
      response: result,
      reservation,
      settled,
      usage,
    })),
  );
