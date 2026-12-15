import {
  DEFAULT_ADAPTIVE_EXECUTION_SETTINGS,
  DEFAULT_USAGE_SAVER_SETTINGS,
  SPECIALIST_AGENT_ROLE_IDS,
  isRuntimeModeAbove,
  type AdaptiveCapability,
  type AdaptiveExecutionDecision,
  type AdaptiveExecutionSettings,
  type ExecutionMode,
  type ExecutionModeTransition,
  type ExecutionModeTransitionDirection,
  type ExecutionTelemetrySnapshot,
  type OrchestrationV2ProviderCapabilities,
  type ProviderInteractionMode,
  type ResolvedExecutionMode,
  type RuntimeMode,
  type SpecialistAgentRoleId,
  type TaskComplexityTier,
  type TaskRiskLevel,
  type TaskSignalProfile,
  type UsageSaverMode,
  type UsageSaverSettings,
} from "@egresscode/contracts";
import * as DateTime from "effect/DateTime";

const MAX_RATIONALE_LENGTH = 500;
const DEFAULT_RATIONALE_FALLBACK = "Adaptive execution route selected.";
const DEFAULT_CONTEXT_BUDGET_BYTES = 12_000;
const MIN_ADAPTIVE_CONTEXT_BUDGET_BYTES = 1_024;
const MAX_ADAPTIVE_CONTEXT_BUDGET_BYTES = 32_768;
export const HYSTERESIS_MIN_TURNS_FOR_DEESCALATION = 2;
export const HYSTERESIS_RISK_MARGIN = 0.15;
const EM_DASH_CHAR = String.fromCharCode(0x2014);
const EN_DASH_CHAR = String.fromCharCode(0x2013);

const COT_TAG_PATTERN =
  /<(thinking|thought|reasoning|analysis|reflection|scratchpad_cot|internal_monologue)\b[^>]*>[\s\S]*?<\/\1>/gi;
const UNCLOSED_COT_TAG_PATTERN =
  /<(thinking|thought|reasoning|analysis|reflection|scratchpad_cot|internal_monologue)\b[^>]*>[\s\S]*$/gi;
const COT_PREFIX_PATTERN =
  /(?:^|\n)\s*(?:chain[- ]of[- ]thought|cot|internal reasoning|thinking)\s*:\s*/gi;
const FILE_PATH_PATTERN =
  /\b(?:[\w.-]+\/)+[\w.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|sql|py|rs|go|java|kt|swift|css|scss|html|yaml|yml|toml|sh)\b|\b[\w.-]+\.(?:ts|tsx|js|jsx|json|sql|py|rs|go|swift|kt)\b/gi;
const NUMBERED_STEP_PATTERN = /(?:^|\n)\s*(?:\d+[.)]|[-*]\s+\[\s?\])\s+\S/g;

const SIMPLE_READONLY_PATTERN =
  /^\s*(?:what\s+is|what\s+does|explain|summarize|describe|how\s+does|where\s+is|show\s+me|list|fix\s+(?:a\s+)?typo|rename\s+(?:the\s+)?(?:variable|symbol))\b/i;
const BROAD_SCOPE_PATTERN =
  /\b(?:across\s+the\s+(?:repo|codebase|monorepo)|all\s+(?:adapters|providers|surfaces|packages)|every\s+surface|full[- ]stack|end[- ]to[- ]end|multiple\s+(?:packages|repos|worktrees)|multi[- ]root|web\s+and\s+mobile|cross[- ]surface)\b/i;
const PARALLEL_WORK_PATTERN =
  /\b(?:in\s+parallel|parallel(?:ize|izable)?|concurrently|workstream(?:s)?|wave(?:s)?|independent\s+(?:slices|modules|tasks)|simultaneously)\b/i;
const MULTI_ROOT_PATTERN =
  /\b(?:multi[- ]root|multiple\s+repos|separate\s+worktrees?|two\s+repos)\b/i;
const CROSS_SURFACE_PATTERN =
  /\b(?:cross[- ]surface|parity|web\s+and\s+mobile|desktop\s+and\s+mobile|contracts.*server.*web|all\s+providers|all\s+adapters)\b/i;
const VERIFICATION_CUE_PATTERN =
  /\b(?:independent\s+review|adversarial\s+review|security\s+audit|cross[- ]check|verify\s+thoroughly|must\s+not\s+break|cannot\s+break|replay[- ]safe|backwards?\s+compat|production\s+incident|regression\s+risk)\b/i;
const UNCERTAINTY_CUE_PATTERN =
  /\b(?:investigate|not\s+sure|root\s+cause|why\s+does|intermittent|flaky|explore|tradeoffs?|compare\s+approaches|unclear|ambiguous|unknown|diagnose|audit)\b/i;
const STEP_CONJUNCTION_PATTERN =
  /\b(?:first|second|third|then|after\s+that|next|finally|additionally|also\s+update)\b/gi;

const DOMAIN_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  [
    "security",
    /\b(?:security|auth(?:entication|orization)?|oauth|token|secret|permission|rbac|sandbox|encrypt(?:ion)?|crypto|credential|xss|csrf|sql\s+injection|vulnerability|policy\s+ceiling)\b/i,
  ],
  [
    "migration",
    /\b(?:migration|schema|sqlite|database|backfill|event\s+replay|replay[- ]safe|contract\s+change|wire\s+format)\b/i,
  ],
  [
    "frontend",
    /\b(?:apps\/web|react|vite|ui\s+component|composer|settings\s+page|browser|desktop|electron|css|mission\s+control)\b/i,
  ],
  ["mobile", /\b(?:apps\/mobile|react\s+native|ios|android|simulator|emulator|mobile)\b/i],
  [
    "backend",
    /\b(?:apps\/server|websocket|rpc|adapter|orchestrat(?:or|ion)|worker|mcp\s+tool|endpoint|server)\b/i,
  ],
  [
    "testing",
    /\b(?:unit\s+test|regression\s+test|vitest|tdd|eval(?:s)?|benchmark|coverage|spec)\b/i,
  ],
  [
    "performance",
    /\b(?:performance|latency|memory\s+leak|profil(?:e|ing)|optimi[sz]e|bottleneck|throughput|cache\s+hit)\b/i,
  ],
  [
    "debugging",
    /\b(?:bug|crash|failure|broken|race\s+condition|deadlock|flaky|regression|stack\s+trace|debug)\b/i,
  ],
  [
    "architecture",
    /\b(?:architecture|refactor|redesign|pipeline|multi[- ]agent|protocol|subsystem|contract)\b/i,
  ],
  [
    "integration",
    /\b(?:integration|end[- ]to[- ]end|e2e|wire\s+up|parity|cross[- ]surface|sync)\b/i,
  ],
];

const INDEPENDENT_VERIFIER_ROLES: ReadonlyArray<SpecialistAgentRoleId> = [
  "security-reviewer",
  "reviewer",
  "test-engineer",
];

export interface UsageSaverPolicyProfile {
  readonly mode: UsageSaverMode;
  readonly scratchpadThresholdOffset: number;
  readonly checklistThresholdOffset: number;
  readonly teamThresholdOffset: number;
  readonly contextBudgetMultiplier: number;
  readonly maxParallelAgentsCap: number;
  readonly preferIndependentVerification: boolean;
  readonly preserveVerificationQuality: boolean;
}

export interface AdaptiveContextByteBudgetInput {
  readonly usageSaver?: UsageSaverSettings;
  readonly resolvedMode: ResolvedExecutionMode;
  readonly activatedCapabilities: ReadonlyArray<AdaptiveCapability>;
  readonly contextWindowTokens?: number | null;
  readonly baseBudgetBytes?: number;
}

export interface TaskSignalExtractionInput {
  readonly prompt: string;
  readonly workspaceRootCount?: number;
  readonly referencedFileCount?: number;
  readonly estimatedStepCount?: number;
  readonly parallelizableWorkstreams?: number;
  readonly hasExistingScratchpadState?: boolean;
  readonly hasExistingChecklistState?: boolean;
  readonly activeChecklistItemCount?: number;
  readonly scratchpadEntryCount?: number;
  readonly explicitSignals?: Partial<TaskSignalProfile>;
}

export interface EvaluateAdaptiveExecutionInput {
  readonly prompt: string;
  readonly settings?: AdaptiveExecutionSettings | undefined;
  readonly usageSaver?: UsageSaverSettings | undefined;
  readonly providerCapabilities?: OrchestrationV2ProviderCapabilities | undefined;
  readonly runtimeMode?: RuntimeMode | undefined;
  readonly maxRuntimeMode?: RuntimeMode | undefined;
  readonly interactionMode?: ProviderInteractionMode | undefined;
  readonly signals?: TaskSignalProfile | undefined;
  readonly signalHints?: Omit<TaskSignalExtractionInput, "prompt"> | undefined;
  readonly availableSpecialistRoles?: ReadonlyArray<SpecialistAgentRoleId> | undefined;
  readonly telemetry?: Partial<ExecutionTelemetrySnapshot> | undefined;
  readonly decidedAt?: string | undefined;
}

export interface EvaluateInFlightTransitionInput {
  readonly currentDecision: AdaptiveExecutionDecision;
  readonly settings?: AdaptiveExecutionSettings | undefined;
  readonly usageSaver?: UsageSaverSettings | undefined;
  readonly providerCapabilities?: OrchestrationV2ProviderCapabilities | undefined;
  readonly runtimeMode?: RuntimeMode | undefined;
  readonly maxRuntimeMode?: RuntimeMode | undefined;
  readonly interactionMode?: ProviderInteractionMode | undefined;
  readonly signals?: TaskSignalProfile | undefined;
  readonly telemetry?: Partial<ExecutionTelemetrySnapshot> | undefined;
  readonly contextOccupancyRatio?: number | undefined;
  readonly discoveredDependencyCount?: number | undefined;
  readonly activeChecklistItemCount?: number | undefined;
  readonly remainingChecklistItemCount?: number | undefined;
  readonly blockedChecklistItemCount?: number | undefined;
  readonly activeRoles?: ReadonlyArray<SpecialistAgentRoleId> | undefined;
  readonly completedRoles?: ReadonlyArray<SpecialistAgentRoleId> | undefined;
  readonly reviewRoundsCompleted?: number | undefined;
  readonly verificationFailureCount?: number | undefined;
  readonly turnsSinceLastTransition?: number | undefined;
  readonly soloBaselineCapabilities?: ReadonlyArray<AdaptiveCapability> | undefined;
  readonly turnId?: string | undefined;
  readonly transitionedAt?: string | undefined;
}

export interface InFlightTransitionResult {
  readonly shouldTransition: boolean;
  readonly transition: ExecutionModeTransition | null;
  readonly nextDecision: AdaptiveExecutionDecision;
}

function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(Math.max(0, Math.min(1, value)) * 1000) / 1000;
}

function clampNonNegativeInt(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.trunc(value);
}

function dedupeCapabilities(
  capabilities: ReadonlyArray<AdaptiveCapability>,
): ReadonlyArray<AdaptiveCapability> {
  const order: ReadonlyArray<AdaptiveCapability> = [
    "scratchpad",
    "checklist",
    "team",
    "reservations",
    "review",
    "compaction",
  ];
  const present = new Set(capabilities);
  return order.filter((cap) => present.has(cap));
}

function dedupeRoles(
  roles: ReadonlyArray<SpecialistAgentRoleId>,
): ReadonlyArray<SpecialistAgentRoleId> {
  const seen = new Set<SpecialistAgentRoleId>();
  const out: Array<SpecialistAgentRoleId> = [];
  for (const role of roles) {
    if (!seen.has(role)) {
      seen.add(role);
      out.push(role);
    }
  }
  return out;
}

function effectiveRuntimeMode(
  runtimeMode: RuntimeMode | undefined,
  maxRuntimeMode: RuntimeMode | undefined,
): RuntimeMode | undefined {
  if (runtimeMode === undefined) return maxRuntimeMode;
  if (maxRuntimeMode === undefined) return runtimeMode;
  return isRuntimeModeAbove(runtimeMode, maxRuntimeMode) ? maxRuntimeMode : runtimeMode;
}

function classifyComplexityTier(
  complexityScore: number,
  parallelizableWorkstreams: number,
  workspaceRootCount: number,
): TaskComplexityTier {
  if (
    (parallelizableWorkstreams >= 2 && complexityScore >= 0.62) ||
    (workspaceRootCount >= 2 && complexityScore >= 0.58)
  ) {
    return "multi_workstream";
  }
  if (complexityScore >= 0.72) return "complex";
  if (complexityScore >= 0.42) return "moderate";
  if (complexityScore >= 0.2) return "simple";
  return "trivial";
}

function classifyRiskLevel(riskScore: number): TaskRiskLevel {
  if (riskScore >= 0.85) return "critical";
  if (riskScore >= 0.65) return "high";
  if (riskScore >= 0.35) return "medium";
  return "low";
}

/** Strips chain-of-thought markers, normalizes dashes, and bounds rationale text to 500 chars. */
export function sanitizeRationaleSummary(raw: string): string {
  const cleaned = raw
    .replace(COT_TAG_PATTERN, " ")
    .replace(UNCLOSED_COT_TAG_PATTERN, " ")
    .trim()
    .replace(COT_PREFIX_PATTERN, "")
    .replaceAll(EM_DASH_CHAR, " - ")
    .replaceAll(EN_DASH_CHAR, "-")
    .replace(/\s+/g, " ")
    .trim();

  if (cleaned.length === 0) return DEFAULT_RATIONALE_FALLBACK;
  if (cleaned.length <= MAX_RATIONALE_LENGTH) return cleaned;
  return `${cleaned.slice(0, MAX_RATIONALE_LENGTH - 3).trimEnd()}...`;
}

export function resolveUsageSaverProfile(
  usageSaver: UsageSaverSettings = DEFAULT_USAGE_SAVER_SETTINGS,
): UsageSaverPolicyProfile {
  const preserve = usageSaver.preserveVerificationQuality;
  switch (usageSaver.mode) {
    case "efficiency-first":
      return {
        mode: "efficiency-first",
        scratchpadThresholdOffset: 0.12,
        checklistThresholdOffset: 0.12,
        teamThresholdOffset: 0.15,
        contextBudgetMultiplier: 0.55,
        maxParallelAgentsCap: 2,
        preferIndependentVerification: false,
        preserveVerificationQuality: preserve,
      };
    case "balanced":
      return {
        mode: "balanced",
        scratchpadThresholdOffset: 0,
        checklistThresholdOffset: 0,
        teamThresholdOffset: 0,
        contextBudgetMultiplier: 1.0,
        maxParallelAgentsCap: 16,
        preferIndependentVerification: false,
        preserveVerificationQuality: preserve,
      };
    case "quality-first":
      return {
        mode: "quality-first",
        scratchpadThresholdOffset: -0.08,
        checklistThresholdOffset: -0.08,
        teamThresholdOffset: -0.08,
        contextBudgetMultiplier: 1.4,
        maxParallelAgentsCap: 16,
        preferIndependentVerification: true,
        preserveVerificationQuality: preserve,
      };
    case "maximum-verification":
      return {
        mode: "maximum-verification",
        scratchpadThresholdOffset: -0.14,
        checklistThresholdOffset: -0.14,
        teamThresholdOffset: -0.14,
        contextBudgetMultiplier: 1.75,
        maxParallelAgentsCap: 16,
        preferIndependentVerification: true,
        preserveVerificationQuality: true,
      };
    case "custom": {
      const budget = usageSaver.customBudget;
      const tightTokenBudget =
        (budget?.maxInputTokens !== undefined && budget.maxInputTokens <= 24_000) ||
        (budget?.maxTotalTokens !== undefined && budget.maxTotalTokens <= 40_000);
      const generousTokenBudget =
        (budget?.maxInputTokens !== undefined && budget.maxInputTokens >= 150_000) ||
        (budget?.maxTotalTokens !== undefined && budget.maxTotalTokens >= 250_000);
      return {
        mode: "custom",
        scratchpadThresholdOffset: tightTokenBudget ? 0.08 : generousTokenBudget ? -0.06 : 0,
        checklistThresholdOffset: tightTokenBudget ? 0.08 : generousTokenBudget ? -0.06 : 0,
        teamThresholdOffset: tightTokenBudget ? 0.1 : generousTokenBudget ? -0.06 : 0,
        contextBudgetMultiplier: tightTokenBudget ? 0.65 : generousTokenBudget ? 1.35 : 1.0,
        maxParallelAgentsCap: budget?.maxParallelSubagents ?? 16,
        preferIndependentVerification: generousTokenBudget,
        preserveVerificationQuality: preserve,
      };
    }
  }
}

export function resolveSoloExecutionSettings(
  adaptiveSettings: AdaptiveExecutionSettings,
): AdaptiveExecutionSettings {
  const capabilities = {
    ...adaptiveSettings.capabilities,
    teamPolicy: "disabled" as const,
  };
  if (adaptiveSettings.executionMode === "native") {
    return {
      ...adaptiveSettings,
      executionMode: "native",
      capabilities,
    };
  }
  const executionMode =
    adaptiveSettings.executionMode === "team" || adaptiveSettings.executionMode === "hybrid"
      ? "auto"
      : adaptiveSettings.executionMode;
  return {
    ...adaptiveSettings,
    executionMode,
    capabilities,
  };
}

export interface ConstrainSoloExecutionDecisionOptions {
  readonly signals?: TaskSignalProfile | undefined;
  readonly usageSaverMode?: UsageSaverMode | undefined;
  readonly decidedAt?: string | undefined;
  readonly reasonCodes?: ReadonlyArray<string> | undefined;
}

function isSoloReasonCodeApplicable(
  code: string,
  context: {
    readonly executionMode: ExecutionMode;
    readonly resolvedMode: ResolvedExecutionMode;
    readonly activatedCapabilities: ReadonlySet<AdaptiveCapability>;
    readonly capabilities: AdaptiveExecutionSettings["capabilities"];
    readonly usageSaverMode: UsageSaverMode;
  },
): boolean {
  switch (code) {
    case "user_override_native":
      return context.executionMode === "native";
    case "user_override_manual":
      return context.executionMode === "manual";
    case "user_override_augmented":
      return context.executionMode === "augmented" && context.resolvedMode === "augmented";
    case "capability_scratchpad_enabled":
      return (
        context.activatedCapabilities.has("scratchpad") &&
        context.capabilities.scratchpadPolicy === "enabled"
      );
    case "scratchpad_state_retention":
    case "repeated_file_reads_cache_needed":
    case "pre_compaction_context_pressure":
      return context.activatedCapabilities.has("scratchpad");
    case "capability_checklist_enabled":
      return (
        context.activatedCapabilities.has("checklist") &&
        context.capabilities.checklistPolicy === "enabled"
      );
    case "checklist_milestone_tracking":
    case "growing_task_dependencies":
      return context.activatedCapabilities.has("checklist");
    case "verification_failure_tracking":
      return (
        context.activatedCapabilities.has("scratchpad") ||
        context.activatedCapabilities.has("checklist")
      );
    case "verification_preserved":
    case "repeated_verification_failures":
    case "risk_crossed_escalation_threshold":
      return context.activatedCapabilities.has("review");
    case "compaction_checkpoint_activated":
      return context.activatedCapabilities.has("compaction");
    case "hysteresis_cooldown_retained":
      return context.activatedCapabilities.size > 0;
    case "localized_low_overhead_task":
      return context.resolvedMode === "native";
    case "overhead_no_longer_justified":
      return true;
    case "usage_saver_maximum_verification":
      return (
        context.usageSaverMode === "maximum-verification" && context.resolvedMode === "augmented"
      );
    default:
      return false;
  }
}

function buildConstrainedSoloReasonCodes(input: {
  readonly rawReasonCodes: ReadonlyArray<string>;
  readonly executionMode: ExecutionMode;
  readonly resolvedMode: ResolvedExecutionMode;
  readonly activatedCapabilities: ReadonlyArray<AdaptiveCapability>;
  readonly capabilities: AdaptiveExecutionSettings["capabilities"];
  readonly usageSaverMode: UsageSaverMode;
}): ReadonlyArray<string> {
  const capSet = new Set<AdaptiveCapability>(input.activatedCapabilities);
  if (input.executionMode === "native") {
    return ["user_override_native"];
  }
  if (input.executionMode === "manual") {
    const manualCodes: Array<string> = ["user_override_manual"];
    if (capSet.has("scratchpad")) manualCodes.push("capability_scratchpad_enabled");
    if (capSet.has("checklist")) manualCodes.push("capability_checklist_enabled");
    return manualCodes;
  }

  const kept: Array<string> = [];
  for (const code of input.rawReasonCodes) {
    if (
      isSoloReasonCodeApplicable(code, {
        executionMode: input.executionMode,
        resolvedMode: input.resolvedMode,
        activatedCapabilities: capSet,
        capabilities: input.capabilities,
        usageSaverMode: input.usageSaverMode,
      })
    ) {
      kept.push(code);
    }
  }
  if (input.executionMode === "augmented" && input.resolvedMode === "augmented") {
    kept.push("user_override_augmented");
  }
  if (capSet.has("scratchpad") && input.capabilities.scratchpadPolicy === "enabled") {
    kept.push("capability_scratchpad_enabled");
  }
  if (capSet.has("checklist") && input.capabilities.checklistPolicy === "enabled") {
    kept.push("capability_checklist_enabled");
  }
  if (input.resolvedMode === "native") {
    if (
      !kept.includes("localized_low_overhead_task") &&
      !kept.includes("overhead_no_longer_justified")
    ) {
      kept.push("localized_low_overhead_task");
    }
  } else {
    const hasNonCooldownReason = kept.some((code) => code !== "hysteresis_cooldown_retained");
    if (!hasNonCooldownReason) {
      if (capSet.has("scratchpad")) {
        kept.push(
          input.capabilities.scratchpadPolicy === "enabled"
            ? "capability_scratchpad_enabled"
            : "scratchpad_state_retention",
        );
      }
      if (capSet.has("checklist")) {
        kept.push(
          input.capabilities.checklistPolicy === "enabled"
            ? "capability_checklist_enabled"
            : "checklist_milestone_tracking",
        );
      }
      if (capSet.has("review")) kept.push("verification_preserved");
      if (capSet.has("compaction")) kept.push("compaction_checkpoint_activated");
    }
  }
  return kept.length > 0 ? [...new Set(kept)] : ["adaptive_default"];
}

export function resolveSoloBaselineCapabilities(
  settings: AdaptiveExecutionSettings,
): ReadonlyArray<AdaptiveCapability> {
  if (settings.executionMode === "native") return [];
  const caps: Array<AdaptiveCapability> = [];
  if (settings.capabilities.scratchpadPolicy === "enabled") caps.push("scratchpad");
  if (settings.capabilities.checklistPolicy === "enabled") caps.push("checklist");
  if (settings.executionMode === "augmented" && caps.length === 0) {
    if (settings.capabilities.scratchpadPolicy !== "disabled") caps.push("scratchpad");
    else if (settings.capabilities.checklistPolicy !== "disabled") caps.push("checklist");
  }
  return dedupeCapabilities(caps);
}

export function constrainSoloExecutionDecision(
  candidate: AdaptiveExecutionDecision,
  soloSettings: AdaptiveExecutionSettings,
  options?: ConstrainSoloExecutionDecisionOptions,
): AdaptiveExecutionDecision {
  const { executionMode, capabilities } = soloSettings;
  const {
    recommendedRoles: _omittedRecommended,
    releasedRoles: _omittedReleased,
    ...rest
  } = candidate;
  const signals = options?.signals ?? candidate.signals;
  const usageSaverMode = options?.usageSaverMode ?? candidate.usageSaverMode;
  const decidedAt = options?.decidedAt ?? candidate.decidedAt;
  const rawReasonCodes = options?.reasonCodes ?? candidate.reasonCodes;

  let activatedCapabilities: ReadonlyArray<AdaptiveCapability>;
  let resolvedMode: ResolvedExecutionMode;
  if (executionMode === "native") {
    resolvedMode = "native";
    activatedCapabilities = [];
  } else {
    const filtered = candidate.activatedCapabilities.filter((cap) => {
      if (cap === "team" || cap === "reservations") return false;
      if (executionMode === "manual") {
        if (cap === "scratchpad") return capabilities.scratchpadPolicy === "enabled";
        if (cap === "checklist") return capabilities.checklistPolicy === "enabled";
        return false;
      }
      if (cap === "scratchpad" && capabilities.scratchpadPolicy === "disabled") return false;
      if (cap === "checklist" && capabilities.checklistPolicy === "disabled") return false;
      return true;
    });
    const caps = new Set<AdaptiveCapability>(filtered);
    if (capabilities.scratchpadPolicy === "enabled") caps.add("scratchpad");
    if (capabilities.checklistPolicy === "enabled") caps.add("checklist");
    activatedCapabilities = dedupeCapabilities([...caps]);
    resolvedMode = activatedCapabilities.length > 0 ? "augmented" : "native";
  }

  const reasonCodes = buildConstrainedSoloReasonCodes({
    rawReasonCodes,
    executionMode,
    resolvedMode,
    activatedCapabilities,
    capabilities,
    usageSaverMode,
  });
  const rationaleSummary =
    signals !== undefined
      ? buildDecisionRationale({
          requestedMode: executionMode,
          resolvedMode,
          activatedCapabilities,
          recommendedRoles: [],
          signals,
          usageSaverMode,
          reasonCodes,
        })
      : sanitizeRationaleSummary(
          `${executionMode !== "auto" ? `Requested ${executionMode} mode; ` : ""}Resolved ${resolvedMode} execution (usage saver: ${usageSaverMode}) with capabilities [${activatedCapabilities.length > 0 ? activatedCapabilities.join(", ") : "none"}].`,
        );

  return {
    ...rest,
    requestedMode: executionMode,
    resolvedMode,
    rationaleSummary,
    reasonCodes,
    activatedCapabilities,
    maxParallelAgents: 1,
    usageSaverMode,
    ...(signals !== undefined ? { signals } : {}),
    decidedAt,
  };
}

export interface AdaptiveContextCeilingInput {
  readonly usageSaver?: UsageSaverSettings;
  readonly contextWindowTokens?: number | null;
}

export function resolveAdaptiveContextCeilingBytes(
  input: AdaptiveContextCeilingInput,
): number | undefined {
  const usageSaver = input.usageSaver ?? DEFAULT_USAGE_SAVER_SETTINGS;
  let ceiling: number | undefined;
  const applyCap = (cap: number) => {
    const normalized = Math.max(0, Math.floor(cap));
    ceiling = ceiling === undefined ? normalized : Math.min(ceiling, normalized);
  };

  if (usageSaver.mode === "custom" && usageSaver.customBudget) {
    const maxInput = usageSaver.customBudget.maxInputTokens;
    const maxTotal = usageSaver.customBudget.maxTotalTokens;
    const tokenCeiling =
      maxInput !== undefined && maxTotal !== undefined
        ? Math.min(maxInput, maxTotal)
        : (maxInput ?? maxTotal);
    if (tokenCeiling !== undefined) {
      // Reserve at most 15% of the custom token budget for injected coordination context (~4 bytes/token).
      applyCap(tokenCeiling * 0.15 * 4);
    }
  }

  if (
    input.contextWindowTokens !== undefined &&
    input.contextWindowTokens !== null &&
    Number.isFinite(input.contextWindowTokens) &&
    input.contextWindowTokens > 0
  ) {
    // Keep injected orchestration state under 10% of the model context window (~4 bytes/token).
    applyCap(input.contextWindowTokens * 0.1 * 4);
  }

  return ceiling;
}

export function resolveAdaptiveContextByteBudget(input: AdaptiveContextByteBudgetInput): number {
  const hasInjectionCapabilities = input.activatedCapabilities.some(
    (cap) =>
      cap === "scratchpad" ||
      cap === "checklist" ||
      cap === "team" ||
      cap === "reservations" ||
      cap === "review",
  );
  if (input.resolvedMode === "native" && !hasInjectionCapabilities) {
    return 0;
  }

  const usageSaver = input.usageSaver ?? DEFAULT_USAGE_SAVER_SETTINGS;
  const profile = resolveUsageSaverProfile(usageSaver);
  const baseBytes = input.baseBudgetBytes ?? DEFAULT_CONTEXT_BUDGET_BYTES;
  const modeMultiplier = input.resolvedMode === "team" ? 1.25 : 1.0;

  let budgetBytes = Math.max(
    MIN_ADAPTIVE_CONTEXT_BUDGET_BYTES,
    Math.round(baseBytes * modeMultiplier * profile.contextBudgetMultiplier),
  );

  const ceiling = resolveAdaptiveContextCeilingBytes({
    usageSaver,
    ...(input.contextWindowTokens !== undefined
      ? { contextWindowTokens: input.contextWindowTokens }
      : {}),
  });
  if (ceiling !== undefined) {
    budgetBytes = Math.min(budgetBytes, ceiling);
  }

  return Math.max(0, Math.min(MAX_ADAPTIVE_CONTEXT_BUDGET_BYTES, budgetBytes));
}

export function extractTaskSignalProfile(input: TaskSignalExtractionInput): TaskSignalProfile {
  const prompt = input.prompt.trim();
  const promptCharCount = prompt.length;
  const detectedDomains: Array<string> = [];
  for (const [domain, pattern] of DOMAIN_PATTERNS) {
    if (pattern.test(prompt)) {
      detectedDomains.push(domain);
    }
  }

  const fileMatches = new Set(
    Array.from(prompt.matchAll(FILE_PATH_PATTERN), (match) => match[0].toLowerCase()),
  );
  const broadScope = BROAD_SCOPE_PATTERN.test(prompt);
  const simpleReadonly = SIMPLE_READONLY_PATTERN.test(prompt) && !broadScope;

  let estimatedFileCount = Math.max(
    clampNonNegativeInt(input.referencedFileCount ?? 0),
    fileMatches.size,
  );
  if (broadScope && estimatedFileCount < 6) {
    estimatedFileCount = 6;
  } else if (estimatedFileCount === 0 && promptCharCount > 0 && !simpleReadonly) {
    estimatedFileCount = detectedDomains.length >= 2 ? 2 : 1;
  }

  const numberedStepCount = Array.from(prompt.matchAll(NUMBERED_STEP_PATTERN)).length;
  const conjunctionCount = Array.from(prompt.matchAll(STEP_CONJUNCTION_PATTERN)).length;
  let estimatedStepCount = Math.max(
    clampNonNegativeInt(input.estimatedStepCount ?? 0),
    clampNonNegativeInt(input.activeChecklistItemCount ?? 0),
    numberedStepCount,
    conjunctionCount >= 2 ? Math.min(6, conjunctionCount + 1) : 0,
  );
  if (estimatedStepCount === 0 && promptCharCount > 0) {
    estimatedStepCount = broadScope ? 4 : simpleReadonly ? 1 : detectedDomains.length >= 2 ? 2 : 1;
  }

  let workspaceRootCount = clampNonNegativeInt(input.workspaceRootCount ?? 1);
  if (MULTI_ROOT_PATTERN.test(prompt) && workspaceRootCount < 2) {
    workspaceRootCount = 2;
  }

  const hasFrontend = detectedDomains.includes("frontend");
  const hasMobile = detectedDomains.includes("mobile");
  const hasBackend = detectedDomains.includes("backend");
  const surfaceCount = Number(hasFrontend) + Number(hasMobile) + Number(hasBackend);
  const requiresCrossSurfaceParity = CROSS_SURFACE_PATTERN.test(prompt) || surfaceCount >= 2;

  let parallelizableWorkstreams = clampNonNegativeInt(input.parallelizableWorkstreams ?? 0);
  if (parallelizableWorkstreams === 0) {
    if (PARALLEL_WORK_PATTERN.test(prompt) || workspaceRootCount >= 2) {
      parallelizableWorkstreams = Math.max(2, workspaceRootCount, surfaceCount);
    } else if (requiresCrossSurfaceParity && estimatedFileCount >= 4) {
      parallelizableWorkstreams = Math.max(2, surfaceCount);
    } else if (promptCharCount > 0) {
      parallelizableWorkstreams = 1;
    }
  }

  const hasSecuritySensitiveScope = detectedDomains.includes("security");
  const hasMigrationDomain = detectedDomains.includes("migration");
  const hasDebuggingDomain = detectedDomains.includes("debugging");
  const hasArchitectureDomain = detectedDomains.includes("architecture");

  const requiresIndependentVerification =
    hasSecuritySensitiveScope ||
    VERIFICATION_CUE_PATTERN.test(prompt) ||
    (hasMigrationDomain && estimatedFileCount >= 2) ||
    (requiresCrossSurfaceParity && estimatedFileCount >= 4) ||
    estimatedFileCount >= 7;

  const hasExistingScratchpadState =
    input.hasExistingScratchpadState === true || (input.scratchpadEntryCount ?? 0) > 0;
  const hasExistingChecklistState =
    input.hasExistingChecklistState === true || (input.activeChecklistItemCount ?? 0) > 0;

  let complexityRaw = 0;
  if (promptCharCount >= 1_500) complexityRaw += 0.22;
  else if (promptCharCount >= 600) complexityRaw += 0.14;
  else if (promptCharCount >= 220) complexityRaw += 0.06;

  if (estimatedFileCount >= 8) complexityRaw += 0.35;
  else if (estimatedFileCount >= 4) complexityRaw += 0.24;
  else if (estimatedFileCount >= 2) complexityRaw += 0.12;

  if (estimatedStepCount >= 6) complexityRaw += 0.28;
  else if (estimatedStepCount >= 3) complexityRaw += 0.18;
  else if (estimatedStepCount >= 2) complexityRaw += 0.08;

  if (workspaceRootCount >= 2) complexityRaw += 0.18;
  if (parallelizableWorkstreams >= 2) complexityRaw += 0.2;
  if (requiresCrossSurfaceParity) complexityRaw += 0.16;
  if (detectedDomains.length >= 3) complexityRaw += 0.12;
  if (hasArchitectureDomain) complexityRaw += 0.1;

  if (
    simpleReadonly &&
    estimatedFileCount <= 1 &&
    estimatedStepCount <= 1 &&
    workspaceRootCount <= 1 &&
    !hasExistingScratchpadState &&
    !hasExistingChecklistState
  ) {
    complexityRaw = Math.min(complexityRaw, 0.16);
  }
  const complexityScore = clampUnit(complexityRaw);

  let riskRaw = 0.05;
  if (hasSecuritySensitiveScope) riskRaw += 0.5;
  if (hasMigrationDomain) riskRaw += 0.3;
  if (requiresCrossSurfaceParity) riskRaw += 0.15;
  if (estimatedFileCount >= 10) riskRaw += 0.22;
  else if (estimatedFileCount >= 5) riskRaw += 0.12;
  if (hasDebuggingDomain && /\b(?:race|deadlock|production|corrupt|data\s+loss)\b/i.test(prompt)) {
    riskRaw += 0.25;
  }
  if (VERIFICATION_CUE_PATTERN.test(prompt)) riskRaw += 0.18;
  if (simpleReadonly && !hasSecuritySensitiveScope && !hasMigrationDomain) {
    riskRaw = Math.min(riskRaw, 0.12);
  }
  const riskScore = clampUnit(riskRaw);

  let uncertaintyRaw = 0.08;
  if (UNCERTAINTY_CUE_PATTERN.test(prompt)) uncertaintyRaw += 0.48;
  if (hasDebuggingDomain && fileMatches.size === 0) uncertaintyRaw += 0.2;
  if (hasArchitectureDomain && fileMatches.size === 0) uncertaintyRaw += 0.18;
  if (workspaceRootCount >= 2 && fileMatches.size === 0) uncertaintyRaw += 0.15;
  if (simpleReadonly && !UNCERTAINTY_CUE_PATTERN.test(prompt)) {
    uncertaintyRaw = Math.min(uncertaintyRaw, 0.15);
  }
  const uncertaintyScore = clampUnit(uncertaintyRaw);

  const overrides = input.explicitSignals;
  const finalComplexity =
    overrides?.complexityScore !== undefined
      ? clampUnit(overrides.complexityScore)
      : complexityScore;
  const finalRisk = overrides?.riskScore !== undefined ? clampUnit(overrides.riskScore) : riskScore;
  const finalUncertainty =
    overrides?.uncertaintyScore !== undefined
      ? clampUnit(overrides.uncertaintyScore)
      : uncertaintyScore;
  const finalFileCount =
    overrides?.estimatedFileCount !== undefined
      ? clampNonNegativeInt(overrides.estimatedFileCount)
      : estimatedFileCount;
  const finalStepCount =
    overrides?.estimatedStepCount !== undefined
      ? clampNonNegativeInt(overrides.estimatedStepCount)
      : estimatedStepCount;
  const finalWorkspaceRoots =
    overrides?.workspaceRootCount !== undefined
      ? clampNonNegativeInt(overrides.workspaceRootCount)
      : workspaceRootCount;
  const finalParallelWorkstreams =
    overrides?.parallelizableWorkstreams !== undefined
      ? clampNonNegativeInt(overrides.parallelizableWorkstreams)
      : parallelizableWorkstreams;

  const finalDomains = overrides?.detectedDomains ?? detectedDomains;

  return {
    complexityScore: finalComplexity,
    riskScore: finalRisk,
    uncertaintyScore: finalUncertainty,
    estimatedFileCount: finalFileCount,
    estimatedStepCount: finalStepCount,
    workspaceRootCount: finalWorkspaceRoots,
    parallelizableWorkstreams: finalParallelWorkstreams,
    requiresCrossSurfaceParity: overrides?.requiresCrossSurfaceParity ?? requiresCrossSurfaceParity,
    requiresIndependentVerification:
      overrides?.requiresIndependentVerification ?? requiresIndependentVerification,
    hasSecuritySensitiveScope: overrides?.hasSecuritySensitiveScope ?? hasSecuritySensitiveScope,
    hasExistingScratchpadState: overrides?.hasExistingScratchpadState ?? hasExistingScratchpadState,
    hasExistingChecklistState: overrides?.hasExistingChecklistState ?? hasExistingChecklistState,
    promptCharCount:
      overrides?.promptCharCount !== undefined
        ? clampNonNegativeInt(overrides.promptCharCount)
        : promptCharCount,
    ...(finalDomains.length > 0 ? { detectedDomains: finalDomains } : {}),
    complexityTier:
      overrides?.complexityTier ??
      classifyComplexityTier(finalComplexity, finalParallelWorkstreams, finalWorkspaceRoots),
    riskLevel: overrides?.riskLevel ?? classifyRiskLevel(finalRisk),
  };
}

function selectSpecialistRoles(input: {
  readonly signals: TaskSignalProfile;
  readonly maxParallelAgents: number;
  readonly usageSaver: UsageSaverSettings;
  readonly escalationRiskThreshold: number;
  readonly interactionMode: ProviderInteractionMode | undefined;
  readonly availableSpecialistRoles: ReadonlyArray<SpecialistAgentRoleId> | undefined;
  readonly verificationRequired: boolean;
}): ReadonlyArray<SpecialistAgentRoleId> {
  const { signals, maxParallelAgents, usageSaver, interactionMode, verificationRequired } = input;
  const allowed = new Set<SpecialistAgentRoleId>(
    input.availableSpecialistRoles ?? SPECIALIST_AGENT_ROLE_IDS,
  );
  const domains = new Set(signals.detectedDomains ?? []);

  const verificationCandidates: Array<SpecialistAgentRoleId> = [];
  if (signals.hasSecuritySensitiveScope || domains.has("security")) {
    verificationCandidates.push("security-reviewer");
  }
  if (
    verificationRequired ||
    signals.riskScore >= input.escalationRiskThreshold ||
    usageSaver.mode === "maximum-verification" ||
    usageSaver.mode === "quality-first"
  ) {
    verificationCandidates.push("reviewer");
  }
  if (
    domains.has("testing") ||
    usageSaver.mode === "maximum-verification" ||
    (verificationRequired && signals.estimatedFileCount >= 4)
  ) {
    verificationCandidates.push("test-engineer");
  }

  const executionCandidates: Array<SpecialistAgentRoleId> = [];
  if (
    domains.has("architecture") ||
    signals.workspaceRootCount >= 2 ||
    signals.complexityTier === "multi_workstream"
  ) {
    executionCandidates.push("architect");
  }
  if (signals.uncertaintyScore >= 0.5) {
    executionCandidates.push("researcher");
  }
  if (domains.has("debugging")) {
    executionCandidates.push("debugger");
  }
  if (interactionMode !== "plan") {
    executionCandidates.push("implementer");
  }
  if (domains.has("performance")) {
    executionCandidates.push("performance-specialist");
  }
  if (
    signals.requiresCrossSurfaceParity ||
    domains.has("integration") ||
    signals.workspaceRootCount >= 2
  ) {
    executionCandidates.push("integration-specialist");
  }

  const filteredVerifiers = dedupeRoles(verificationCandidates).filter((role) => allowed.has(role));
  const filteredExecution = dedupeRoles(executionCandidates).filter((role) => allowed.has(role));

  const selected: Array<SpecialistAgentRoleId> = [];
  const cap = Math.max(1, maxParallelAgents);

  // Preserve at least one independent verifier slot before filling execution specialists.
  const reserveVerifierSlot =
    usageSaver.preserveVerificationQuality && verificationRequired && filteredVerifiers.length > 0;
  const reservedVerifier = reserveVerifierSlot ? filteredVerifiers[0] : undefined;
  const executionLimit = reservedVerifier !== undefined ? Math.max(0, cap - 1) : cap;

  for (const role of filteredExecution) {
    if (selected.length >= executionLimit) break;
    selected.push(role);
  }
  if (reservedVerifier !== undefined && !selected.includes(reservedVerifier)) {
    selected.push(reservedVerifier);
  }
  for (const role of filteredVerifiers) {
    if (selected.length >= cap) break;
    if (!selected.includes(role)) {
      selected.push(role);
    }
  }

  if (selected.length === 0) {
    const fallback: SpecialistAgentRoleId =
      interactionMode === "plan" ? "architect" : "implementer";
    if (allowed.has(fallback)) {
      selected.push(fallback);
    } else if (allowed.size > 0) {
      const first = SPECIALIST_AGENT_ROLE_IDS.find((role) => allowed.has(role));
      if (first) selected.push(first);
    }
  }

  return selected;
}

function providerSupportsTeamCoordination(
  capabilities: OrchestrationV2ProviderCapabilities | undefined,
): boolean {
  if (capabilities === undefined) return true;
  return capabilities.subagents.supportsSubagents || capabilities.tools.supportsMcpTools;
}

export function isSlashCommandPrompt(text: string): boolean {
  return /^\s*\/[^\s/]+(?:\s|$)/u.test(text);
}

export function canAuthorizeNamedTeam(input: {
  readonly settings?: AdaptiveExecutionSettings | undefined;
  readonly providerCapabilities?: OrchestrationV2ProviderCapabilities | undefined;
  readonly runtimeMode?: RuntimeMode | undefined;
  readonly maxRuntimeMode?: RuntimeMode | undefined;
}): boolean {
  const settings = input.settings ?? DEFAULT_ADAPTIVE_EXECUTION_SETTINGS;
  if (settings.executionMode === "native") return false;
  if (!providerSupportsTeamCoordination(input.providerCapabilities)) return false;
  const runtime = effectiveRuntimeMode(input.runtimeMode, input.maxRuntimeMode);
  if (
    runtime === "approval-required" &&
    input.providerCapabilities?.approvals.approvalsCanOriginateFromSubagents === false
  ) {
    return false;
  }
  return true;
}

function computeMaxParallelAgents(input: {
  readonly policyMax: number;
  readonly usageSaverProfile: UsageSaverPolicyProfile;
  readonly effectiveRuntime: RuntimeMode | undefined;
  readonly providerCapabilities: OrchestrationV2ProviderCapabilities | undefined;
  readonly interactionMode: ProviderInteractionMode | undefined;
  readonly reasonCodes: Array<string>;
}): number {
  let maxAgents = Math.max(1, Math.min(16, Math.trunc(input.policyMax)));
  if (input.usageSaverProfile.maxParallelAgentsCap < maxAgents) {
    maxAgents = Math.max(1, input.usageSaverProfile.maxParallelAgentsCap);
    input.reasonCodes.push(`usage_saver_parallel_cap_${input.usageSaverProfile.mode}`);
  }
  if (input.effectiveRuntime === "approval-required") {
    const subagentApprovalsSupported =
      input.providerCapabilities?.approvals.approvalsCanOriginateFromSubagents ?? true;
    const supervisedCap = subagentApprovalsSupported ? 2 : 1;
    if (supervisedCap < maxAgents) {
      maxAgents = supervisedCap;
      input.reasonCodes.push("runtime_mode_supervised_cap");
    }
  }
  const providerSubagentCap = input.providerCapabilities?.adaptiveExecution.maxConcurrentSubagents;
  const usesNativeSubagentsOnly = input.providerCapabilities?.tools.supportsMcpTools === false;
  if (
    usesNativeSubagentsOnly &&
    providerSubagentCap !== undefined &&
    providerSubagentCap > 0 &&
    providerSubagentCap < maxAgents
  ) {
    maxAgents = providerSubagentCap;
    input.reasonCodes.push("provider_subagent_cap");
  }
  if (input.interactionMode === "plan" && maxAgents > 3) {
    maxAgents = 3;
    input.reasonCodes.push("plan_mode_parallel_cap");
  }
  return Math.max(1, maxAgents);
}

function buildDecisionRationale(input: {
  readonly requestedMode: ExecutionMode;
  readonly resolvedMode: ResolvedExecutionMode;
  readonly activatedCapabilities: ReadonlyArray<AdaptiveCapability>;
  readonly recommendedRoles: ReadonlyArray<SpecialistAgentRoleId>;
  readonly signals: TaskSignalProfile;
  readonly usageSaverMode: UsageSaverMode;
  readonly reasonCodes: ReadonlyArray<string>;
}): string {
  const capList =
    input.activatedCapabilities.length > 0 ? input.activatedCapabilities.join(", ") : "none";
  const roleSuffix =
    input.recommendedRoles.length > 0
      ? ` Recommended roles: ${input.recommendedRoles.join(", ")}.`
      : "";
  const tier = input.signals.complexityTier ?? "simple";
  const risk = input.signals.riskLevel ?? "low";
  const overrideNote =
    input.requestedMode !== "auto" ? `Requested ${input.requestedMode} mode; ` : "";

  const text = `${overrideNote}Resolved ${input.resolvedMode} execution (${tier} complexity, ${risk} risk, usage saver: ${input.usageSaverMode}) with capabilities [${capList}].${roleSuffix}`;
  return sanitizeRationaleSummary(text);
}

export function evaluateAdaptiveExecution(
  input: EvaluateAdaptiveExecutionInput,
): AdaptiveExecutionDecision {
  const settings = input.settings ?? DEFAULT_ADAPTIVE_EXECUTION_SETTINGS;
  const usageSaver = input.usageSaver ?? settings.usageSaver ?? DEFAULT_USAGE_SAVER_SETTINGS;
  const usageProfile = resolveUsageSaverProfile(usageSaver);
  const signals =
    input.signals ??
    extractTaskSignalProfile({
      prompt: input.prompt,
      ...input.signalHints,
    });
  const decidedAt = input.decidedAt ?? DateTime.formatIso(DateTime.nowUnsafe());
  const requestedMode = settings.executionMode;
  const reasonCodes: Array<string> = [];
  const runtime = effectiveRuntimeMode(input.runtimeMode, input.maxRuntimeMode);
  const providerCanTeam = providerSupportsTeamCoordination(input.providerCapabilities);
  const supervisedBlocksTeam =
    runtime === "approval-required" &&
    input.providerCapabilities?.approvals.approvalsCanOriginateFromSubagents === false;
  const providerSupportsCompaction =
    input.providerCapabilities?.adaptiveExecution.supportsCompaction === true;

  const maxParallelAgents = computeMaxParallelAgents({
    policyMax: settings.orchestrationPolicy.maxParallelAgents,
    usageSaverProfile: usageProfile,
    effectiveRuntime: runtime,
    providerCapabilities: input.providerCapabilities,
    interactionMode: input.interactionMode,
    reasonCodes,
  });

  const verificationRequired =
    signals.requiresIndependentVerification ||
    signals.hasSecuritySensitiveScope ||
    signals.riskScore >= settings.orchestrationPolicy.escalationRiskThreshold ||
    signals.riskLevel === "critical" ||
    (usageProfile.mode === "maximum-verification" && signals.complexityScore >= 0.25);

  const canUseScratchpad = settings.capabilities.scratchpadPolicy !== "disabled";
  const canUseChecklist = settings.capabilities.checklistPolicy !== "disabled";
  const canUseTeam =
    settings.capabilities.teamPolicy !== "disabled" && providerCanTeam && !supervisedBlocksTeam;

  const scratchpadThreshold = clampUnit(0.42 + usageProfile.scratchpadThresholdOffset);
  const checklistThreshold = clampUnit(0.48 + usageProfile.checklistThresholdOffset);
  const teamComplexityThreshold = clampUnit(0.58 + usageProfile.teamThresholdOffset);
  const fileCountForScratchpad = usageProfile.mode === "efficiency-first" ? 5 : 3;
  const stepCountForChecklist = usageProfile.mode === "efficiency-first" ? 5 : 3;

  const autoNeedsScratchpad =
    canUseScratchpad &&
    (settings.capabilities.scratchpadPolicy === "enabled" ||
      signals.hasExistingScratchpadState ||
      signals.uncertaintyScore >= scratchpadThreshold ||
      signals.estimatedFileCount >= fileCountForScratchpad ||
      signals.promptCharCount >= 900 ||
      signals.complexityScore >= scratchpadThreshold);

  const autoNeedsChecklist =
    canUseChecklist &&
    (settings.capabilities.checklistPolicy === "enabled" ||
      signals.hasExistingChecklistState ||
      signals.estimatedStepCount >= stepCountForChecklist ||
      signals.requiresCrossSurfaceParity ||
      signals.complexityScore >= checklistThreshold);

  const autoNeedsReview =
    verificationRequired ||
    (usageProfile.preferIndependentVerification &&
      (signals.riskScore >= 0.35 || signals.complexityScore >= 0.45));

  const needsCompaction =
    providerSupportsCompaction &&
    (signals.promptCharCount >= 4_000 || (input.telemetry?.contextInjectionBytes ?? 0) >= 16_000);

  let resolvedMode: ResolvedExecutionMode;
  const capabilities: Array<AdaptiveCapability> = [];
  let recommendedRoles: ReadonlyArray<SpecialistAgentRoleId> = [];

  if (requestedMode === "native") {
    resolvedMode = "native";
    reasonCodes.push("user_override_native");
  } else if (requestedMode === "manual") {
    reasonCodes.push("user_override_manual");
    if (settings.capabilities.scratchpadPolicy === "enabled") capabilities.push("scratchpad");
    if (settings.capabilities.checklistPolicy === "enabled") capabilities.push("checklist");
    if (
      settings.capabilities.teamPolicy === "enabled" &&
      providerCanTeam &&
      !supervisedBlocksTeam
    ) {
      resolvedMode = "team";
      capabilities.push("team");
      if (autoNeedsReview && usageSaver.preserveVerificationQuality) capabilities.push("review");
      if (input.interactionMode !== "plan" && signals.estimatedFileCount >= 3) {
        capabilities.push("reservations");
      }
      recommendedRoles = selectSpecialistRoles({
        signals,
        maxParallelAgents,
        usageSaver,
        escalationRiskThreshold: settings.orchestrationPolicy.escalationRiskThreshold,
        interactionMode: input.interactionMode,
        availableSpecialistRoles: input.availableSpecialistRoles,
        verificationRequired,
      });
    } else {
      if (settings.capabilities.teamPolicy === "enabled" && supervisedBlocksTeam) {
        reasonCodes.push("supervised_mode_blocks_team_fallback");
      }
      resolvedMode = capabilities.length > 0 ? "augmented" : "native";
    }
  } else if (requestedMode === "augmented") {
    resolvedMode = "augmented";
    reasonCodes.push("user_override_augmented");
    if (autoNeedsScratchpad) capabilities.push("scratchpad");
    if (autoNeedsChecklist) capabilities.push("checklist");
    if (capabilities.length === 0) {
      if (canUseScratchpad) capabilities.push("scratchpad");
      else if (canUseChecklist) capabilities.push("checklist");
    }
    if (autoNeedsReview) capabilities.push("review");
    if (needsCompaction) capabilities.push("compaction");
  } else if (requestedMode === "team") {
    reasonCodes.push("user_override_team");
    if (!providerCanTeam || supervisedBlocksTeam) {
      resolvedMode = "augmented";
      reasonCodes.push(
        !providerCanTeam
          ? "provider_lacks_delegation_fallback"
          : "supervised_mode_blocks_team_fallback",
      );
      if (canUseScratchpad) capabilities.push("scratchpad");
      if (canUseChecklist) capabilities.push("checklist");
      if (autoNeedsReview) capabilities.push("review");
    } else {
      resolvedMode = "team";
      capabilities.push("team");
      if (canUseScratchpad && (autoNeedsScratchpad || signals.estimatedFileCount >= 2)) {
        capabilities.push("scratchpad");
      }
      if (canUseChecklist && (autoNeedsChecklist || signals.estimatedStepCount >= 2)) {
        capabilities.push("checklist");
      }
      if (
        input.interactionMode !== "plan" &&
        (signals.parallelizableWorkstreams >= 2 || signals.estimatedFileCount >= 3)
      ) {
        capabilities.push("reservations");
      }
      if (autoNeedsReview) capabilities.push("review");
      if (needsCompaction) capabilities.push("compaction");
      recommendedRoles = selectSpecialistRoles({
        signals,
        maxParallelAgents,
        usageSaver,
        escalationRiskThreshold: settings.orchestrationPolicy.escalationRiskThreshold,
        interactionMode: input.interactionMode,
        availableSpecialistRoles: input.availableSpecialistRoles,
        verificationRequired,
      });
    }
  } else if (requestedMode === "hybrid") {
    resolvedMode = "hybrid";
    reasonCodes.push("user_override_hybrid");
    if (autoNeedsScratchpad) capabilities.push("scratchpad");
    if (autoNeedsChecklist) capabilities.push("checklist");
    if (autoNeedsReview) capabilities.push("review");
    if (needsCompaction) capabilities.push("compaction");
  } else {
    // Auto adaptive routing across Modes A, B, C, and D.
    const teamForced = settings.capabilities.teamPolicy === "enabled" && canUseTeam;
    const teamJustified =
      canUseTeam &&
      (teamForced ||
        signals.complexityTier === "multi_workstream" ||
        (signals.parallelizableWorkstreams >= 2 &&
          signals.complexityScore >= teamComplexityThreshold) ||
        (signals.workspaceRootCount >= 2 &&
          signals.complexityScore >= clampUnit(0.45 + usageProfile.teamThresholdOffset)) ||
        (signals.requiresCrossSurfaceParity &&
          signals.estimatedFileCount >= 4 &&
          signals.complexityScore >= clampUnit(0.5 + usageProfile.teamThresholdOffset)) ||
        ((signals.riskScore >= settings.orchestrationPolicy.escalationRiskThreshold ||
          signals.riskLevel === "critical") &&
          (signals.requiresIndependentVerification || signals.hasSecuritySensitiveScope)) ||
        (usageProfile.mode === "maximum-verification" &&
          signals.complexityScore >= 0.45 &&
          (signals.requiresIndependentVerification || signals.estimatedFileCount >= 3)));

    const hybridJustified =
      !teamJustified &&
      canUseTeam &&
      settings.orchestrationPolicy.allowDynamicEscalation &&
      ((signals.uncertaintyScore >= 0.55 &&
        signals.complexityScore >= 0.25 &&
        signals.complexityScore < teamComplexityThreshold) ||
        (signals.riskScore >=
          Math.max(0.42, settings.orchestrationPolicy.escalationRiskThreshold - 0.18) &&
          signals.complexityScore >= 0.28));

    if (teamJustified) {
      resolvedMode = "team";
      if (teamForced) reasonCodes.push("capability_team_enabled");
      if (signals.parallelizableWorkstreams >= 2) reasonCodes.push("parallel_workstreams");
      if (signals.workspaceRootCount >= 2) reasonCodes.push("multi_root_scope");
      if (signals.requiresCrossSurfaceParity) reasonCodes.push("cross_surface_parity");
      if (signals.riskScore >= settings.orchestrationPolicy.escalationRiskThreshold) {
        reasonCodes.push("high_risk_independent_verification");
      }
      if (usageProfile.mode === "maximum-verification") {
        reasonCodes.push("usage_saver_maximum_verification");
      }
      capabilities.push("team");
      if (canUseScratchpad && (autoNeedsScratchpad || signals.workspaceRootCount >= 2)) {
        capabilities.push("scratchpad");
      }
      if (canUseChecklist && (autoNeedsChecklist || signals.parallelizableWorkstreams >= 2)) {
        capabilities.push("checklist");
      }
      if (
        input.interactionMode !== "plan" &&
        (signals.parallelizableWorkstreams >= 2 || signals.estimatedFileCount >= 3)
      ) {
        capabilities.push("reservations");
      }
      if (autoNeedsReview) capabilities.push("review");
      if (needsCompaction) capabilities.push("compaction");
      recommendedRoles = selectSpecialistRoles({
        signals,
        maxParallelAgents,
        usageSaver,
        escalationRiskThreshold: settings.orchestrationPolicy.escalationRiskThreshold,
        interactionMode: input.interactionMode,
        availableSpecialistRoles: input.availableSpecialistRoles,
        verificationRequired,
      });
    } else if (hybridJustified) {
      resolvedMode = "hybrid";
      reasonCodes.push("hybrid_uncertain_or_borderline_scope");
      if (autoNeedsScratchpad) {
        capabilities.push("scratchpad");
        reasonCodes.push("scratchpad_state_retention");
      }
      if (autoNeedsChecklist) {
        capabilities.push("checklist");
        reasonCodes.push("checklist_milestone_tracking");
      }
      if (autoNeedsReview) {
        capabilities.push("review");
        reasonCodes.push("verification_preserved");
      }
      if (needsCompaction) capabilities.push("compaction");
    } else if (autoNeedsScratchpad || autoNeedsChecklist || autoNeedsReview) {
      resolvedMode = "augmented";
      if (autoNeedsScratchpad) {
        capabilities.push("scratchpad");
        reasonCodes.push(
          settings.capabilities.scratchpadPolicy === "enabled"
            ? "capability_scratchpad_enabled"
            : "scratchpad_state_retention",
        );
      }
      if (autoNeedsChecklist) {
        capabilities.push("checklist");
        reasonCodes.push(
          settings.capabilities.checklistPolicy === "enabled"
            ? "capability_checklist_enabled"
            : "checklist_milestone_tracking",
        );
      }
      if (autoNeedsReview) {
        capabilities.push("review");
        reasonCodes.push("verification_preserved");
      }
      if (needsCompaction) capabilities.push("compaction");
    } else {
      resolvedMode = "native";
      reasonCodes.push("localized_low_overhead_task");
    }
  }

  const activatedCapabilities = dedupeCapabilities(capabilities);
  const finalMaxParallel = resolvedMode === "team" ? maxParallelAgents : 1;
  const finalReasonCodes =
    reasonCodes.length > 0 ? [...new Set(reasonCodes)] : ["adaptive_default"];

  return {
    requestedMode,
    resolvedMode,
    rationaleSummary: buildDecisionRationale({
      requestedMode,
      resolvedMode,
      activatedCapabilities,
      recommendedRoles,
      signals,
      usageSaverMode: usageSaver.mode,
      reasonCodes: finalReasonCodes,
    }),
    reasonCodes: finalReasonCodes,
    activatedCapabilities,
    ...(recommendedRoles.length > 0 ? { recommendedRoles } : {}),
    maxParallelAgents: finalMaxParallel,
    usageSaverMode: usageSaver.mode,
    signals,
    decidedAt,
  };
}

function isRetainedTeamStillEligible(input: {
  readonly requestedMode: ExecutionMode;
  readonly teamPolicy: AdaptiveExecutionSettings["capabilities"]["teamPolicy"];
  readonly providerCanTeam: boolean;
  readonly supervisedBlocksTeam: boolean;
}): boolean {
  if (!input.providerCanTeam || input.supervisedBlocksTeam) return false;
  switch (input.requestedMode) {
    case "team":
      return true;
    case "manual":
      return input.teamPolicy === "enabled";
    case "auto":
      return input.teamPolicy !== "disabled";
    case "native":
    case "augmented":
    case "hybrid":
      return false;
  }
}

function sameCapabilitySet(
  left: ReadonlyArray<AdaptiveCapability>,
  right: ReadonlyArray<AdaptiveCapability>,
): boolean {
  return left.length === right.length && left.every((cap, index) => cap === right[index]);
}

function sameRoleList(
  left: ReadonlyArray<SpecialistAgentRoleId> | undefined,
  right: ReadonlyArray<SpecialistAgentRoleId> | undefined,
): boolean {
  const l = left ?? [];
  const r = right ?? [];
  return l.length === r.length && l.every((role, index) => role === r[index]);
}

function constrainRetainedTeamDecision(input: {
  readonly currentDecision: AdaptiveExecutionDecision;
  readonly settings: AdaptiveExecutionSettings;
  readonly hasExplicitSettings: boolean;
  readonly usageSaver: UsageSaverSettings;
  readonly usageProfile: UsageSaverPolicyProfile;
  readonly providerCapabilities: OrchestrationV2ProviderCapabilities | undefined;
  readonly runtimeMode: RuntimeMode | undefined;
  readonly maxRuntimeMode: RuntimeMode | undefined;
  readonly interactionMode: ProviderInteractionMode | undefined;
  readonly signals: TaskSignalProfile | undefined;
  readonly telemetry: Partial<ExecutionTelemetrySnapshot> | undefined;
  readonly transitionedAt: string;
  readonly turnId: string | undefined;
}):
  | { readonly kind: "downgrade"; readonly result: InFlightTransitionResult }
  | { readonly kind: "retained"; readonly decision: AdaptiveExecutionDecision } {
  const { currentDecision, settings, usageSaver, usageProfile, transitionedAt } = input;
  if (currentDecision.resolvedMode !== "team") {
    return { kind: "retained", decision: currentDecision };
  }

  const requestedMode = input.hasExplicitSettings
    ? settings.executionMode
    : currentDecision.requestedMode;
  const runtime = effectiveRuntimeMode(input.runtimeMode, input.maxRuntimeMode);
  const providerCanTeam = providerSupportsTeamCoordination(input.providerCapabilities);
  const supervisedBlocksTeam =
    runtime === "approval-required" &&
    input.providerCapabilities?.approvals.approvalsCanOriginateFromSubagents === false;
  const effectiveSettings: AdaptiveExecutionSettings =
    requestedMode === settings.executionMode
      ? settings
      : { ...settings, executionMode: requestedMode };
  const effectiveSignals = input.signals ?? extractTaskSignalProfile({ prompt: "" });

  if (
    !isRetainedTeamStillEligible({
      requestedMode,
      teamPolicy: effectiveSettings.capabilities.teamPolicy,
      providerCanTeam,
      supervisedBlocksTeam,
    })
  ) {
    const downgraded = evaluateAdaptiveExecution({
      prompt: "",
      signals: effectiveSignals,
      settings: effectiveSettings,
      usageSaver,
      providerCapabilities: input.providerCapabilities,
      runtimeMode: input.runtimeMode,
      maxRuntimeMode: input.maxRuntimeMode,
      interactionMode: input.interactionMode,
      telemetry: input.telemetry,
      decidedAt: transitionedAt,
    });
    const deactivatedCapabilities = currentDecision.activatedCapabilities.filter(
      (cap) => !downgraded.activatedCapabilities.includes(cap),
    );
    const transition: ExecutionModeTransition = {
      fromMode: currentDecision.resolvedMode,
      toMode: downgraded.resolvedMode,
      direction: downgraded.resolvedMode === "native" ? "deescalate" : "reconfigure",
      rationaleSummary: downgraded.rationaleSummary,
      reasonCodes: downgraded.reasonCodes,
      activatedCapabilities: downgraded.activatedCapabilities,
      ...(deactivatedCapabilities.length > 0 ? { deactivatedCapabilities } : {}),
      releasedRoles: currentDecision.recommendedRoles ?? [],
      transitionedAt,
      ...(input.turnId ? { turnId: input.turnId } : {}),
    };
    return {
      kind: "downgrade",
      result: {
        shouldTransition: true,
        transition,
        nextDecision: downgraded,
      },
    };
  }

  const nextCaps = new Set<AdaptiveCapability>(currentDecision.activatedCapabilities);
  nextCaps.add("team");
  const { scratchpadPolicy, checklistPolicy } = effectiveSettings.capabilities;
  if (scratchpadPolicy === "disabled") {
    nextCaps.delete("scratchpad");
  } else if (scratchpadPolicy === "enabled") {
    nextCaps.add("scratchpad");
  } else if (requestedMode === "manual") {
    nextCaps.delete("scratchpad");
  }
  if (checklistPolicy === "disabled") {
    nextCaps.delete("checklist");
  } else if (checklistPolicy === "enabled") {
    nextCaps.add("checklist");
  } else if (requestedMode === "manual") {
    nextCaps.delete("checklist");
  }
  if (input.interactionMode === "plan") {
    nextCaps.delete("reservations");
  }
  if (
    input.providerCapabilities !== undefined &&
    input.providerCapabilities.adaptiveExecution.supportsCompaction !== true
  ) {
    nextCaps.delete("compaction");
  }
  const activatedCapabilities = dedupeCapabilities([...nextCaps]);

  const parallelReasonCodes: Array<string> = [];
  const policyMaxParallel = computeMaxParallelAgents({
    policyMax: effectiveSettings.orchestrationPolicy.maxParallelAgents,
    usageSaverProfile: usageProfile,
    effectiveRuntime: runtime,
    providerCapabilities: input.providerCapabilities,
    interactionMode: input.interactionMode,
    reasonCodes: parallelReasonCodes,
  });
  const maxParallelAgents = Math.min(currentDecision.maxParallelAgents, policyMaxParallel);

  let recommendedRoles: ReadonlyArray<SpecialistAgentRoleId> =
    currentDecision.recommendedRoles ?? [];
  if (input.interactionMode === "plan" && recommendedRoles.includes("implementer")) {
    const filtered = recommendedRoles.filter((role) => role !== "implementer");
    recommendedRoles =
      filtered.length > 0
        ? filtered
        : selectSpecialistRoles({
            signals: effectiveSignals,
            availableSpecialistRoles: undefined,
            maxParallelAgents,
            usageSaver,
            escalationRiskThreshold: effectiveSettings.orchestrationPolicy.escalationRiskThreshold,
            interactionMode: "plan",
            verificationRequired:
              effectiveSignals.requiresIndependentVerification ||
              effectiveSignals.hasSecuritySensitiveScope ||
              effectiveSignals.riskScore >=
                effectiveSettings.orchestrationPolicy.escalationRiskThreshold ||
              effectiveSignals.riskLevel === "critical",
          });
  }
  if (recommendedRoles.length > maxParallelAgents) {
    recommendedRoles = recommendedRoles.slice(0, maxParallelAgents);
  }

  const changed =
    requestedMode !== currentDecision.requestedMode ||
    !sameCapabilitySet(currentDecision.activatedCapabilities, activatedCapabilities) ||
    maxParallelAgents !== currentDecision.maxParallelAgents ||
    !sameRoleList(currentDecision.recommendedRoles, recommendedRoles) ||
    usageSaver.mode !== currentDecision.usageSaverMode;
  if (!changed) {
    return { kind: "retained", decision: currentDecision };
  }

  const nextReasonCodes = currentDecision.reasonCodes.filter((code) => {
    if (
      !activatedCapabilities.includes("scratchpad") &&
      (code === "capability_scratchpad_enabled" || code === "scratchpad_state_retention")
    ) {
      return false;
    }
    if (
      !activatedCapabilities.includes("checklist") &&
      (code === "capability_checklist_enabled" || code === "checklist_milestone_tracking")
    ) {
      return false;
    }
    return true;
  });
  if (
    scratchpadPolicy === "enabled" &&
    activatedCapabilities.includes("scratchpad") &&
    !nextReasonCodes.includes("capability_scratchpad_enabled")
  ) {
    nextReasonCodes.push("capability_scratchpad_enabled");
  }
  if (
    checklistPolicy === "enabled" &&
    activatedCapabilities.includes("checklist") &&
    !nextReasonCodes.includes("capability_checklist_enabled")
  ) {
    nextReasonCodes.push("capability_checklist_enabled");
  }
  for (const code of parallelReasonCodes) {
    if (!nextReasonCodes.includes(code)) nextReasonCodes.push(code);
  }
  const finalReasonCodes = nextReasonCodes.length > 0 ? nextReasonCodes : ["adaptive_default"];
  const rationaleSummary =
    input.signals !== undefined
      ? buildDecisionRationale({
          requestedMode,
          resolvedMode: "team",
          activatedCapabilities,
          recommendedRoles,
          signals: input.signals,
          usageSaverMode: usageSaver.mode,
          reasonCodes: finalReasonCodes,
        })
      : sanitizeRationaleSummary(
          `${requestedMode !== "auto" ? `Requested ${requestedMode} mode; ` : ""}Resolved team execution (usage saver: ${usageSaver.mode}) with capabilities [${activatedCapabilities.join(", ")}].${recommendedRoles.length > 0 ? ` Recommended roles: ${recommendedRoles.join(", ")}.` : ""}`,
        );
  const { recommendedRoles: _omittedRoles, ...rest } = currentDecision;
  return {
    kind: "retained",
    decision: {
      ...rest,
      requestedMode,
      resolvedMode: "team",
      rationaleSummary,
      reasonCodes: finalReasonCodes,
      activatedCapabilities,
      ...(recommendedRoles.length > 0 ? { recommendedRoles } : {}),
      maxParallelAgents,
      usageSaverMode: usageSaver.mode,
      ...(input.signals !== undefined ? { signals: input.signals } : {}),
      decidedAt: transitionedAt,
    },
  };
}

export function evaluateInFlightTransition(
  input: EvaluateInFlightTransitionInput,
): InFlightTransitionResult {
  const settings = input.settings ?? DEFAULT_ADAPTIVE_EXECUTION_SETTINGS;
  const usageSaver = input.usageSaver ?? settings.usageSaver ?? DEFAULT_USAGE_SAVER_SETTINGS;
  const usageProfile = resolveUsageSaverProfile(usageSaver);
  const transitionedAt = input.transitionedAt ?? DateTime.formatIso(DateTime.nowUnsafe());
  const signals = input.signals ?? input.currentDecision.signals;

  const constrained = constrainRetainedTeamDecision({
    currentDecision: input.currentDecision,
    settings,
    hasExplicitSettings: input.settings !== undefined,
    usageSaver,
    usageProfile,
    providerCapabilities: input.providerCapabilities,
    runtimeMode: input.runtimeMode,
    maxRuntimeMode: input.maxRuntimeMode,
    interactionMode: input.interactionMode,
    signals,
    telemetry: input.telemetry,
    transitionedAt,
    turnId: input.turnId,
  });
  if (constrained.kind === "downgrade") {
    return constrained.result;
  }
  const currentDecision = constrained.decision;

  const noTransition = (): InFlightTransitionResult => ({
    shouldTransition: false,
    transition: null,
    nextDecision: currentDecision,
  });

  if (
    !settings.orchestrationPolicy.allowDynamicEscalation ||
    currentDecision.requestedMode === "native" ||
    currentDecision.requestedMode === "manual"
  ) {
    return noTransition();
  }

  const runtime = effectiveRuntimeMode(input.runtimeMode, input.maxRuntimeMode);
  const providerCanTeam = providerSupportsTeamCoordination(input.providerCapabilities);
  const supervisedBlocksTeam =
    runtime === "approval-required" &&
    input.providerCapabilities?.approvals.approvalsCanOriginateFromSubagents === false;
  const canUseTeam =
    settings.capabilities.teamPolicy !== "disabled" && providerCanTeam && !supervisedBlocksTeam;
  const canUseScratchpad = settings.capabilities.scratchpadPolicy !== "disabled";
  const canUseChecklist = settings.capabilities.checklistPolicy !== "disabled";
  const providerSupportsCompaction =
    input.providerCapabilities?.adaptiveExecution.supportsCompaction === true;

  const currentCaps = new Set<AdaptiveCapability>(currentDecision.activatedCapabilities);
  const nextCaps = new Set<AdaptiveCapability>(currentDecision.activatedCapabilities);
  const deactivatedCaps: Array<AdaptiveCapability> = [];
  const reasonCodes: Array<string> = [];

  const contextPressure = (input.contextOccupancyRatio ?? 0) >= 0.75;
  const highRiskThreshold = settings.orchestrationPolicy.escalationRiskThreshold;
  const riskScore = signals?.riskScore ?? 0;
  const riskCrossedThreshold = riskScore >= highRiskThreshold || signals?.riskLevel === "critical";
  const discoveredDependencies = clampNonNegativeInt(input.discoveredDependencyCount ?? 0);
  const activeChecklistItems = clampNonNegativeInt(input.activeChecklistItemCount ?? 0);
  const remainingChecklistItems = clampNonNegativeInt(
    input.remainingChecklistItemCount ?? activeChecklistItems,
  );
  const blockedChecklistItems = clampNonNegativeInt(input.blockedChecklistItemCount ?? 0);
  const verificationFailures = clampNonNegativeInt(
    input.verificationFailureCount ?? input.telemetry?.verificationFailCount ?? 0,
  );
  const repeatedFileReads = clampNonNegativeInt(input.telemetry?.repeatedFileReadCount ?? 0);
  const turnsSinceLast = input.turnsSinceLastTransition;

  // 1. Check escalation triggers (immediate on safety/context pressure/failures).
  if (contextPressure) {
    if (canUseScratchpad && !nextCaps.has("scratchpad")) {
      nextCaps.add("scratchpad");
      reasonCodes.push("pre_compaction_context_pressure");
    }
    if (providerSupportsCompaction && !nextCaps.has("compaction")) {
      nextCaps.add("compaction");
      reasonCodes.push("compaction_checkpoint_activated");
    }
  }

  if (repeatedFileReads >= 3 && canUseScratchpad && !nextCaps.has("scratchpad")) {
    nextCaps.add("scratchpad");
    reasonCodes.push("repeated_file_reads_cache_needed");
  }

  if (
    (discoveredDependencies >= 2 || activeChecklistItems >= 3) &&
    canUseChecklist &&
    !nextCaps.has("checklist")
  ) {
    nextCaps.add("checklist");
    reasonCodes.push("growing_task_dependencies");
  }

  if (verificationFailures >= 1) {
    if (canUseScratchpad && !nextCaps.has("scratchpad")) {
      nextCaps.add("scratchpad");
      reasonCodes.push("verification_failure_tracking");
    }
    if (canUseChecklist && !nextCaps.has("checklist")) {
      nextCaps.add("checklist");
      reasonCodes.push("verification_failure_tracking");
    }
    if (verificationFailures >= 2 && !nextCaps.has("review")) {
      nextCaps.add("review");
      reasonCodes.push("repeated_verification_failures");
    }
  }

  const maxReviewRounds = settings.orchestrationPolicy.maxReviewRounds;
  const reviewRoundsCompleted = clampNonNegativeInt(input.reviewRoundsCompleted ?? 0);
  const reviewBudgetRemaining = reviewRoundsCompleted < maxReviewRounds;

  const shouldEscalateToTeam =
    currentDecision.resolvedMode !== "team" &&
    canUseTeam &&
    ((riskCrossedThreshold && reviewBudgetRemaining) ||
      (verificationFailures >= 2 && reviewBudgetRemaining) ||
      (discoveredDependencies >= 4 &&
        ((signals?.parallelizableWorkstreams ?? 1) >= 2 || blockedChecklistItems >= 1)));

  let toMode: ResolvedExecutionMode = currentDecision.resolvedMode;
  let direction: ExecutionModeTransitionDirection | null = null;
  let nextRoles: ReadonlyArray<SpecialistAgentRoleId> = currentDecision.recommendedRoles ?? [];
  const releasedRoles: Array<SpecialistAgentRoleId> = [];

  if (shouldEscalateToTeam) {
    toMode = "team";
    direction = "escalate";
    nextCaps.add("team");
    if (riskCrossedThreshold) reasonCodes.push("risk_crossed_escalation_threshold");
    if (discoveredDependencies >= 4) reasonCodes.push("parallel_dependencies_discovered");
    if (canUseScratchpad) nextCaps.add("scratchpad");
    if (canUseChecklist) nextCaps.add("checklist");
    if (riskCrossedThreshold || verificationFailures >= 2) nextCaps.add("review");
    if (input.interactionMode !== "plan" && discoveredDependencies >= 3) {
      nextCaps.add("reservations");
    }

    const escalationMaxAgents = computeMaxParallelAgents({
      policyMax: settings.orchestrationPolicy.maxParallelAgents,
      usageSaverProfile: usageProfile,
      effectiveRuntime: runtime,
      providerCapabilities: input.providerCapabilities,
      interactionMode: input.interactionMode,
      reasonCodes,
    });

    const escalationRoles: Array<SpecialistAgentRoleId> = [];
    if (signals?.hasSecuritySensitiveScope) {
      escalationRoles.push("security-reviewer");
    } else if (riskCrossedThreshold || verificationFailures >= 2) {
      escalationRoles.push("reviewer");
    }
    if (verificationFailures >= 2) {
      escalationRoles.push("debugger");
    }
    if (discoveredDependencies >= 4 && input.interactionMode !== "plan") {
      escalationRoles.push("implementer");
    }
    if (escalationRoles.length === 0) {
      escalationRoles.push("reviewer");
    }
    nextRoles = dedupeRoles([...(input.activeRoles ?? []), ...escalationRoles]).slice(
      0,
      escalationMaxAgents,
    );
  } else if (currentDecision.resolvedMode === "native" && nextCaps.size > currentCaps.size) {
    toMode = "augmented";
    direction = "escalate";
  } else if (nextCaps.size > currentCaps.size) {
    toMode = currentDecision.resolvedMode;
    direction = "reconfigure";
  }

  // 2. Check role release and hysteresis-guarded de-escalation when not escalating.
  if (direction === null) {
    const activeRoles = input.activeRoles ?? currentDecision.recommendedRoles ?? [];
    const completedSet = new Set<SpecialistAgentRoleId>(input.completedRoles ?? []);

    for (const role of activeRoles) {
      if (completedSet.has(role)) {
        releasedRoles.push(role);
      }
    }
    const remainingRoles = activeRoles.filter((role) => !completedSet.has(role));

    if (!reviewBudgetRemaining) {
      for (const verifier of INDEPENDENT_VERIFIER_ROLES) {
        if (
          activeRoles.includes(verifier) &&
          completedSet.has(verifier) &&
          !releasedRoles.includes(verifier)
        ) {
          releasedRoles.push(verifier);
        }
      }
      if (releasedRoles.length > 0) {
        reasonCodes.push("max_review_rounds_reached");
      }
    }

    const hysteresisSatisfied =
      turnsSinceLast === undefined || turnsSinceLast >= HYSTERESIS_MIN_TURNS_FOR_DEESCALATION;
    const riskBelowHysteresis =
      riskScore <= Math.max(0, highRiskThreshold - HYSTERESIS_RISK_MARGIN);
    const workConcluding =
      remainingRoles.length === 0 &&
      remainingChecklistItems <= 1 &&
      blockedChecklistItems === 0 &&
      verificationFailures === 0 &&
      !contextPressure;

    if (
      currentDecision.resolvedMode === "team" &&
      currentDecision.requestedMode !== "team" &&
      hysteresisSatisfied &&
      riskBelowHysteresis &&
      workConcluding &&
      (releasedRoles.length > 0 || activeRoles.length === 0)
    ) {
      const keepAugmented =
        remainingChecklistItems > 0 ||
        signals?.hasExistingScratchpadState === true ||
        currentCaps.has("scratchpad");
      toMode = keepAugmented ? "augmented" : "native";
      direction = "deescalate";
      reasonCodes.push("team_collaboration_no_longer_needed");
      if (nextCaps.delete("team")) deactivatedCaps.push("team");
      if (nextCaps.delete("reservations")) deactivatedCaps.push("reservations");
      if (toMode === "native") {
        deactivatedCaps.push(...nextCaps);
        nextCaps.clear();
      }
      nextRoles = [];
    } else if (releasedRoles.length > 0) {
      toMode = currentDecision.resolvedMode;
      direction = "reconfigure";
      reasonCodes.push("released_completed_specialist_roles");
      nextRoles = remainingRoles;
    } else if (
      currentDecision.resolvedMode === "augmented" &&
      (currentDecision.requestedMode !== "augmented" ||
        input.soloBaselineCapabilities !== undefined) &&
      hysteresisSatisfied &&
      riskBelowHysteresis &&
      remainingChecklistItems === 0 &&
      blockedChecklistItems === 0 &&
      verificationFailures === 0 &&
      !contextPressure &&
      signals?.hasExistingScratchpadState !== true &&
      signals?.hasExistingChecklistState !== true
    ) {
      const hasSoloBaseline = input.soloBaselineCapabilities !== undefined;
      const pinnedCaps = new Set<AdaptiveCapability>();
      if (hasSoloBaseline) {
        for (const cap of input.soloBaselineCapabilities) {
          if (
            (cap === "scratchpad" && !canUseScratchpad) ||
            (cap === "checklist" && !canUseChecklist)
          ) {
            continue;
          }
          pinnedCaps.add(cap);
        }
      } else {
        if (settings.capabilities.scratchpadPolicy === "enabled") pinnedCaps.add("scratchpad");
        if (settings.capabilities.checklistPolicy === "enabled") pinnedCaps.add("checklist");
      }
      const releasableCaps = [...nextCaps].filter((cap) => !pinnedCaps.has(cap));
      if (releasableCaps.length > 0) {
        for (const cap of releasableCaps) {
          if (nextCaps.delete(cap)) deactivatedCaps.push(cap);
        }
        if (hasSoloBaseline) {
          for (const cap of pinnedCaps) {
            nextCaps.add(cap);
          }
        }
        toMode = nextCaps.size > 0 ? "augmented" : "native";
        direction = toMode === "native" ? "deescalate" : "reconfigure";
        reasonCodes.push("overhead_no_longer_justified");
        nextRoles = [];
      }
    }
  }

  if (direction === null) {
    return noTransition();
  }

  const activatedCapabilities = dedupeCapabilities([...nextCaps]);
  const dedupedDeactivated = dedupeCapabilities(deactivatedCaps);
  const dedupedReleased = dedupeRoles(releasedRoles);
  const dedupedReasons = reasonCodes.length > 0 ? [...new Set(reasonCodes)] : ["in_flight_update"];

  const transitionRationale = sanitizeRationaleSummary(
    `In-flight ${direction} from ${currentDecision.resolvedMode} to ${toMode}: ${dedupedReasons.join(", ")}.`,
  );

  const transition: ExecutionModeTransition = {
    fromMode: currentDecision.resolvedMode,
    toMode,
    direction,
    rationaleSummary: transitionRationale,
    reasonCodes: dedupedReasons,
    activatedCapabilities,
    ...(dedupedDeactivated.length > 0 ? { deactivatedCapabilities: dedupedDeactivated } : {}),
    releasedRoles: dedupedReleased,
    transitionedAt,
    ...(input.turnId ? { turnId: input.turnId } : {}),
  };

  const nextMaxParallel =
    toMode === "team"
      ? computeMaxParallelAgents({
          policyMax: settings.orchestrationPolicy.maxParallelAgents,
          usageSaverProfile: usageProfile,
          effectiveRuntime: runtime,
          providerCapabilities: input.providerCapabilities,
          interactionMode: input.interactionMode,
          reasonCodes: [],
        })
      : 1;

  const nextDecision: AdaptiveExecutionDecision = {
    requestedMode: currentDecision.requestedMode,
    resolvedMode: toMode,
    rationaleSummary: transitionRationale,
    reasonCodes: dedupedReasons,
    activatedCapabilities,
    ...(nextRoles.length > 0 ? { recommendedRoles: nextRoles } : {}),
    ...(dedupedReleased.length > 0 ? { releasedRoles: dedupedReleased } : {}),
    maxParallelAgents: nextMaxParallel,
    usageSaverMode: usageSaver.mode,
    ...(signals ? { signals } : {}),
    decidedAt: transitionedAt,
  };

  return {
    shouldTransition: true,
    transition,
    nextDecision,
  };
}
