import {
  DEFAULT_ADAPTIVE_PROVIDER_CAPABILITIES,
  isRuntimeModeAbove,
  type OrchestrationV2AdaptiveCapabilities,
  type OrchestrationV2ProviderCapabilities,
  type ProviderOptionDescriptor,
  type RuntimeMode,
  type ServerProviderAuthStatus,
  type ServerProviderModel,
} from "@egresscode/contracts";

import type { ProviderCatalogModel } from "./ModelCatalog.ts";

const REASONING_OPTION_ID_PATTERN = /(?:reason|effort|think|thought)/i;

export interface RuntimeModelCapabilityMetadata {
  readonly modelSlug?: string;
  readonly contextWindowTokens?: number | null;
  readonly supportsReasoningEffort?: boolean;
  readonly supportsStructuredOutput?: boolean;
  readonly supportsCompaction?: boolean;
  readonly supportsCostTelemetry?: boolean;
  readonly optionDescriptors?: ReadonlyArray<ProviderOptionDescriptor>;
}

export interface RuntimeCapabilityConstraints {
  readonly mcpSessionActive?: boolean;
  readonly cliAvailable?: boolean;
  readonly authenticated?: boolean;
  readonly authStatus?: ServerProviderAuthStatus;
  readonly observedCompactionSupport?: boolean;
  readonly observedNativeTaskManagement?: boolean;
  readonly observedMaxConcurrentSubagents?: number;
  readonly runtimeMode?: RuntimeMode;
  readonly maxRuntimeMode?: RuntimeMode;
}

export interface ResolveValidatedProviderCapabilitiesInput {
  readonly staticCapabilities: OrchestrationV2ProviderCapabilities;
  readonly model?: ServerProviderModel | ProviderCatalogModel | null;
  readonly modelMetadata?: RuntimeModelCapabilityMetadata;
  readonly constraints?: RuntimeCapabilityConstraints;
}

export interface ValidatedProviderCapabilitiesResult {
  readonly capabilities: OrchestrationV2ProviderCapabilities;
  readonly effectiveContextWindowTokens: number | null;
  readonly isSessionReady: boolean;
  readonly degradationReasons: ReadonlyArray<string>;
  readonly validatedAtRuntime: boolean;
}

function normalizePositiveInt(value: number | null | undefined): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return null;
  }
  return Math.trunc(value);
}

function normalizeNonNegativeInt(value: number | undefined): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  return Math.trunc(value);
}

function hasReasoningOptionDescriptor(
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | undefined,
): boolean {
  if (!descriptors || descriptors.length === 0) return false;
  return descriptors.some(
    (descriptor) =>
      (descriptor.type === "select" && descriptor.role === "reasoning") ||
      REASONING_OPTION_ID_PATTERN.test(descriptor.id),
  );
}

function resolveEffectiveRuntimeMode(
  runtimeMode: RuntimeMode | undefined,
  maxRuntimeMode: RuntimeMode | undefined,
): RuntimeMode | undefined {
  if (runtimeMode === undefined) return maxRuntimeMode;
  if (maxRuntimeMode === undefined) return runtimeMode;
  return isRuntimeModeAbove(runtimeMode, maxRuntimeMode) ? maxRuntimeMode : runtimeMode;
}

function isUnauthenticatedStatus(status: ServerProviderAuthStatus | undefined): boolean {
  return status === "unauthenticated";
}

/**
 * Merges static adapter capabilities with runtime model metadata and live CLI/auth/MCP
 * constraints without mutating adapter defaults.
 */
export function resolveValidatedProviderCapabilities(
  input: ResolveValidatedProviderCapabilitiesInput,
): ValidatedProviderCapabilitiesResult {
  const staticCaps = input.staticCapabilities;
  const staticAdaptive: OrchestrationV2AdaptiveCapabilities = {
    ...DEFAULT_ADAPTIVE_PROVIDER_CAPABILITIES,
    ...staticCaps.adaptiveExecution,
  };
  const constraints = input.constraints;
  const modelMeta = input.modelMetadata;
  const degradationReasons: Array<string> = [];

  const optionDescriptors =
    modelMeta?.optionDescriptors ?? input.model?.capabilities?.optionDescriptors;
  const descriptorSupportsReasoning = hasReasoningOptionDescriptor(optionDescriptors);

  const effectiveContextWindowTokens =
    normalizePositiveInt(modelMeta?.contextWindowTokens) ??
    normalizePositiveInt(staticAdaptive.defaultContextWindowTokens);

  const supportsReasoningEffort =
    modelMeta?.supportsReasoningEffort ??
    (staticAdaptive.supportsReasoningEffort || descriptorSupportsReasoning);
  const supportsStructuredOutput =
    modelMeta?.supportsStructuredOutput ?? staticAdaptive.supportsStructuredOutput;
  const supportsCompaction =
    constraints?.observedCompactionSupport ??
    modelMeta?.supportsCompaction ??
    staticAdaptive.supportsCompaction;
  const supportsCostTelemetry =
    modelMeta?.supportsCostTelemetry ?? staticAdaptive.supportsCostTelemetry;
  const supportsNativeTaskManagement =
    constraints?.observedNativeTaskManagement ?? staticAdaptive.supportsNativeTaskManagement;

  let isSessionReady = true;
  let supportsMultipleProviderThreadsPerSession =
    staticCaps.sessions.supportsMultipleProviderThreadsPerSession;
  let supportsModelSwitchInSession = staticCaps.sessions.supportsModelSwitchInSession;
  let supportsRuntimeModeSwitchInSession = staticCaps.sessions.supportsRuntimeModeSwitchInSession;
  let supportsMcpTools = staticCaps.tools.supportsMcpTools;
  let supportsSubagents = staticCaps.subagents.supportsSubagents;
  let maxConcurrentSubagents =
    normalizeNonNegativeInt(constraints?.observedMaxConcurrentSubagents) ??
    Math.max(0, Math.trunc(staticAdaptive.maxConcurrentSubagents));

  if (constraints?.mcpSessionActive === false) {
    if (supportsMcpTools) {
      degradationReasons.push("mcp_session_inactive");
    }
    supportsMcpTools = false;
  }

  if (constraints?.cliAvailable === false) {
    degradationReasons.push("cli_unavailable");
    isSessionReady = false;
    supportsMultipleProviderThreadsPerSession = false;
    supportsModelSwitchInSession = false;
    supportsRuntimeModeSwitchInSession = false;
    supportsMcpTools = false;
    supportsSubagents = false;
    maxConcurrentSubagents = 0;
  }

  if (constraints?.authenticated === false || isUnauthenticatedStatus(constraints?.authStatus)) {
    degradationReasons.push("provider_unauthenticated");
    isSessionReady = false;
    supportsMultipleProviderThreadsPerSession = false;
    supportsSubagents = false;
    maxConcurrentSubagents = 0;
  }

  const effectiveRuntime = resolveEffectiveRuntimeMode(
    constraints?.runtimeMode,
    constraints?.maxRuntimeMode,
  );
  if (
    effectiveRuntime === "approval-required" &&
    !staticCaps.approvals.approvalsCanOriginateFromSubagents
  ) {
    degradationReasons.push("subagent_approvals_unsupported_in_supervised_mode");
    supportsSubagents = false;
    maxConcurrentSubagents = 0;
  }

  if (!supportsSubagents && !supportsMcpTools) {
    maxConcurrentSubagents = 0;
  }

  let maxRecommendedHandoffChars = staticCaps.context.maxRecommendedHandoffChars;
  if (effectiveContextWindowTokens !== null && maxRecommendedHandoffChars !== null) {
    // Keep handoff recommendation within half the effective context window (~4 bytes/token -> 2 chars/token ceiling).
    const boundedChars = Math.max(1_024, Math.floor(effectiveContextWindowTokens * 2));
    if (maxRecommendedHandoffChars > boundedChars) {
      maxRecommendedHandoffChars = boundedChars;
    }
  }

  const capabilities: OrchestrationV2ProviderCapabilities = {
    sessions: {
      ...staticCaps.sessions,
      supportsMultipleProviderThreadsPerSession,
      supportsModelSwitchInSession,
      supportsRuntimeModeSwitchInSession,
    },
    threads: { ...staticCaps.threads },
    turns: { ...staticCaps.turns },
    streaming: { ...staticCaps.streaming },
    tools: {
      ...staticCaps.tools,
      supportsMcpTools,
    },
    approvals: { ...staticCaps.approvals },
    planning: { ...staticCaps.planning },
    subagents: {
      ...staticCaps.subagents,
      supportsSubagents,
    },
    context: {
      ...staticCaps.context,
      maxRecommendedHandoffChars,
    },
    checkpointing: { ...staticCaps.checkpointing },
    identity: { ...staticCaps.identity },
    runtimePolicy: { ...staticCaps.runtimePolicy },
    adaptiveExecution: {
      supportsCompaction,
      defaultContextWindowTokens: effectiveContextWindowTokens,
      supportsNativeTaskManagement,
      supportsStructuredOutput,
      supportsReasoningEffort,
      supportsCostTelemetry,
      maxConcurrentSubagents,
    },
  };

  const validatedAtRuntime =
    input.model != null ||
    modelMeta !== undefined ||
    (constraints !== undefined && Object.keys(constraints).length > 0);

  return {
    capabilities,
    effectiveContextWindowTokens,
    isSessionReady,
    degradationReasons: [...new Set(degradationReasons)],
    validatedAtRuntime,
  };
}
