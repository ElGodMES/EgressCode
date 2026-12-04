import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import {
  AdaptiveExecutionDecision,
  AdaptiveExecutionSettings,
  AdaptiveOrchestrationPolicy,
  ALL_BUILT_IN_AGENT_ROLES,
  CHECKLIST_ITEM_STATUSES,
  ChecklistItemStatus,
  DEFAULT_ADAPTIVE_EXECUTION_SETTINGS,
  DEFAULT_ADAPTIVE_ORCHESTRATION_POLICY,
  DEFAULT_ADAPTIVE_PROVIDER_CAPABILITIES,
  DEFAULT_AGENT_ROLES,
  DEFAULT_SERVER_SETTINGS,
  DEFAULT_USAGE_SAVER_SETTINGS,
  EMPTY_EXECUTION_TELEMETRY_SNAPSHOT,
  EXECUTION_MODES,
  ExecutionModeTransition,
  ExecutionTelemetrySnapshot,
  LESSON_DISTILLATION_STATUSES,
  LessonDistillationStatus,
  OrchestrationV2ProviderCapabilities,
  OrchestrationV2ScratchpadEntry,
  OrchestrationV2ThreadScratchpad,
  OrchestrationV2ThreadScratchpadItem,
  PROJECT_SCOPED_SERVER_SETTING_KEYS,
  ProjectId,
  SCRATCHPAD_ENTRY_KINDS,
  SCRATCHPAD_SCOPES,
  ScratchpadEntryMetadata,
  ServerSettings,
  ServerSettingsPatch,
  SPECIALIST_AGENT_ROLE_IDS,
  SPECIALIST_AGENT_ROLES,
  ThreadId,
  USAGE_SAVER_MODES,
  UsageProviderKind,
  UsageSaverSettings,
  VERIFICATION_EVIDENCE_KINDS,
  VerificationEvidence,
} from "./index.ts";

const legacyProviderCapabilities = {
  sessions: {
    supportsMultipleProviderThreadsPerSession: false,
    supportsModelSwitchInSession: false,
    supportsProviderSwitchingViaHandoff: true,
    supportsRuntimeModeSwitchInSession: false,
    pendingRequestsSurviveRestart: false,
  },
  threads: {
    canCreateEmptyThread: true,
    canReadThreadSnapshot: false,
    canRollbackThread: true,
    canForkThread: false,
    canForkFromTurn: false,
    canForkFromSubagentThread: false,
    exposesNativeThreadId: true,
  },
  turns: {
    exposesNativeTurnId: false,
    emitsTurnStarted: true,
    emitsTurnCompleted: true,
    supportsInterrupt: true,
    supportsActiveSteering: false,
    supportsSteeringByInterruptRestart: true,
    supportsQueuedMessages: true,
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
    supportsMcpTools: false,
    supportsDynamicToolCallbacks: false,
  },
  approvals: {
    supportsCommandApproval: true,
    supportsFileReadApproval: true,
    supportsFileChangeApproval: true,
    supportsApplyPatchApproval: false,
    approvalsHaveNativeRequestIds: false,
    approvalCallbacksAreLiveOnly: true,
    approvalsCanOriginateFromSubagents: false,
  },
  planning: {
    emitsPlanUpdated: true,
    emitsTodoList: true,
    emitsProposedPlan: false,
    supportsStructuredQuestions: true,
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
    acceptsSystemContext: false,
    acceptsDeveloperContext: false,
    acceptsSyntheticUserContext: true,
    canGenerateSummaries: true,
    canConsumeHandoffSummaries: true,
    supportsDeltaHandoff: true,
    supportsFullThreadHandoff: true,
    maxRecommendedHandoffChars: null,
  },
  checkpointing: {
    appCanCheckpointFilesystem: true,
    supportsNestedCheckpointScopes: true,
    providerCanRollbackConversation: true,
    providerRollbackReturnsSnapshot: true,
    providerCanReadConversationSnapshot: false,
  },
  identity: {
    nativeThreadIds: "strong",
    nativeTurnIds: "weak",
    nativeItemIds: "weak",
    nativeRequestIds: "weak",
  },
} as const;

describe("OrchestrationV2ProviderCapabilities adaptiveExecution replay safety", () => {
  const decodeCapabilities = Schema.decodeUnknownSync(OrchestrationV2ProviderCapabilities);
  const encodeCapabilities = Schema.encodeSync(OrchestrationV2ProviderCapabilities);

  it("defaults adaptiveExecution when decoding legacy persisted capabilities JSON", () => {
    const decoded = decodeCapabilities(legacyProviderCapabilities);
    expect(decoded.adaptiveExecution).toEqual(DEFAULT_ADAPTIVE_PROVIDER_CAPABILITIES);
    expect(decoded.runtimePolicy).toEqual({ enforcement: "client-boundary" });
  });

  it("round-trips explicit adaptiveExecution provider capabilities", () => {
    const explicitAdaptive = {
      supportsCompaction: true,
      defaultContextWindowTokens: 200_000,
      supportsNativeTaskManagement: true,
      supportsStructuredOutput: true,
      supportsReasoningEffort: true,
      supportsCostTelemetry: true,
      maxConcurrentSubagents: 6,
    };
    const decoded = decodeCapabilities({
      ...legacyProviderCapabilities,
      runtimePolicy: { enforcement: "native" },
      adaptiveExecution: explicitAdaptive,
    });
    expect(decoded.adaptiveExecution).toEqual(explicitAdaptive);
    expect(decodeCapabilities(encodeCapabilities(decoded)).adaptiveExecution).toEqual(
      explicitAdaptive,
    );
  });
});

describe("AdaptiveOrchestrationPolicy review rounds", () => {
  it("defaults to 100 and preserves explicit lower review limits", () => {
    const decode = Schema.decodeUnknownSync(AdaptiveOrchestrationPolicy);
    expect(decode({}).maxReviewRounds).toBe(100);
    expect(DEFAULT_ADAPTIVE_ORCHESTRATION_POLICY.maxReviewRounds).toBe(100);
    expect(decode({ maxReviewRounds: 0 }).maxReviewRounds).toBe(0);
    expect(decode({ maxReviewRounds: 2 }).maxReviewRounds).toBe(2);
    expect(decode({ maxReviewRounds: 3 }).maxReviewRounds).toBe(3);
    expect(decode({ maxReviewRounds: 100 }).maxReviewRounds).toBe(100);
    expect(() => decode({ maxReviewRounds: 101 })).toThrow();
    expect(() => decode({ maxReviewRounds: 1.5 })).toThrow();
  });
});

describe("AdaptiveExecutionSettings and UsageSaverSettings", () => {
  const decodeAdaptive = Schema.decodeUnknownSync(AdaptiveExecutionSettings);
  const encodeAdaptive = Schema.encodeSync(AdaptiveExecutionSettings);
  const decodeUsageSaver = Schema.decodeUnknownSync(UsageSaverSettings);
  const encodeUsageSaver = Schema.encodeSync(UsageSaverSettings);

  it("decodes empty objects to defaults", () => {
    expect(decodeAdaptive({})).toEqual(DEFAULT_ADAPTIVE_EXECUTION_SETTINGS);
    expect(decodeUsageSaver({})).toEqual(DEFAULT_USAGE_SAVER_SETTINGS);
  });

  it("round-trips explicit adaptive execution and custom usage saver budgets", () => {
    const configured = {
      executionMode: "hybrid" as const,
      capabilities: {
        scratchpadPolicy: "enabled" as const,
        checklistPolicy: "auto" as const,
        teamPolicy: "enabled" as const,
      },
      orchestrationPolicy: {
        maxParallelAgents: 6,
        maxReviewRounds: 3,
        escalationRiskThreshold: 0.65,
        allowDynamicEscalation: true,
        reservationConflictMode: "enforce" as const,
      },
      usageSaver: {
        mode: "custom" as const,
        customBudget: {
          maxInputTokens: 120_000,
          maxOutputTokens: 24_000,
          maxTotalTokens: 144_000,
          maxDurationMs: 300_000,
          maxMcpCalls: 40,
          maxCostUsd: 2.5,
          maxParallelSubagents: 4,
        },
        preserveVerificationQuality: true,
      },
    };
    const decoded = decodeAdaptive(configured);
    expect(decoded).toEqual(configured);
    expect(decodeAdaptive(encodeAdaptive(decoded))).toEqual(configured);
    expect(decodeUsageSaver(encodeUsageSaver(decoded.usageSaver))).toEqual(configured.usageSaver);
  });

  it("covers all declared execution modes and usage saver modes", () => {
    expect(EXECUTION_MODES).toEqual(["auto", "native", "augmented", "team", "hybrid", "manual"]);
    expect(USAGE_SAVER_MODES).toEqual([
      "efficiency-first",
      "balanced",
      "quality-first",
      "maximum-verification",
      "custom",
    ]);
    expect(DEFAULT_ADAPTIVE_ORCHESTRATION_POLICY.reservationConflictMode).toBe("warn");
  });

  it("rejects out-of-range orchestration policy values", () => {
    expect(() =>
      decodeAdaptive({
        orchestrationPolicy: {
          escalationRiskThreshold: 1.5,
        },
      }),
    ).toThrow();
    expect(() =>
      decodeAdaptive({
        orchestrationPolicy: {
          maxParallelAgents: 0,
        },
      }),
    ).toThrow();
    expect(() =>
      decodeAdaptive({
        orchestrationPolicy: {
          maxReviewRounds: 101,
        },
      }),
    ).toThrow();
    expect(
      decodeAdaptive({
        orchestrationPolicy: {
          maxReviewRounds: 100,
        },
      }).orchestrationPolicy.maxReviewRounds,
    ).toBe(100);
    expect(decodeAdaptive({}).orchestrationPolicy.maxReviewRounds).toBe(100);
  });
});

describe("ScratchpadEntryMetadata, ChecklistItemStatus, VerificationEvidence, and Telemetry", () => {
  const decodeMetadata = Schema.decodeUnknownSync(ScratchpadEntryMetadata);
  const encodeMetadata = Schema.encodeSync(ScratchpadEntryMetadata);
  const decodeStatus = Schema.decodeUnknownSync(ChecklistItemStatus);
  const decodeEvidence = Schema.decodeUnknownSync(VerificationEvidence);
  const encodeEvidence = Schema.encodeSync(VerificationEvidence);
  const decodeTelemetry = Schema.decodeUnknownSync(ExecutionTelemetrySnapshot);
  const encodeTelemetry = Schema.encodeSync(ExecutionTelemetrySnapshot);
  const decodeDecision = Schema.decodeUnknownSync(AdaptiveExecutionDecision);
  const decodeTransition = Schema.decodeUnknownSync(ExecutionModeTransition);
  const decodeItem = Schema.decodeUnknownSync(OrchestrationV2ThreadScratchpadItem);
  const decodeEntry = Schema.decodeUnknownSync(OrchestrationV2ScratchpadEntry);
  const decodeScratchpad = Schema.decodeUnknownSync(OrchestrationV2ThreadScratchpad);
  const encodeScratchpad = Schema.encodeSync(OrchestrationV2ThreadScratchpad);

  it("round-trips ScratchpadEntryMetadata across all kinds and scopes", () => {
    const metadata = {
      id: "entry-1",
      kind: "verified_fact" as const,
      scope: "project" as const,
      verified: true,
      confidence: 0.95,
      root: "/repo/apps/server",
      files: ["packages/contracts/src/adaptiveExecution.ts"],
      fileHashes: { "packages/contracts/src/adaptiveExecution.ts": "sha256:abc123" },
      tags: ["contracts", "wave-1"],
      version: 2,
      supersedesId: "entry-0",
      expiresAt: "2026-12-01T00:00:00.000Z",
      stale: false,
      staleReason: "Verified against HEAD",
      contentHash: "sha256:def456",
    };
    const decoded = decodeMetadata(metadata);
    expect(decoded).toEqual(metadata);
    expect(decodeMetadata(encodeMetadata(decoded))).toEqual(metadata);

    for (const kind of SCRATCHPAD_ENTRY_KINDS) {
      expect(
        decodeMetadata({ id: `k-${kind}`, kind, scope: "team", verified: false, version: 1 }).kind,
      ).toBe(kind);
    }
    for (const scope of SCRATCHPAD_SCOPES) {
      expect(
        decodeMetadata({ id: `s-${scope}`, kind: "note", scope, verified: false, version: 1 })
          .scope,
      ).toBe(scope);
    }
  });

  it("supports blocked and failed checklist statuses and verification evidence", () => {
    expect(CHECKLIST_ITEM_STATUSES).toEqual([
      "pending",
      "in_progress",
      "blocked",
      "failed",
      "completed",
    ]);
    expect(decodeStatus("blocked")).toBe("blocked");
    expect(decodeStatus("failed")).toBe("failed");

    const evidence = {
      kind: "completion_receipt" as const,
      passed: true,
      summary: "All targeted contract tests and typecheck passed",
      command: "vp test run packages/contracts/src/adaptiveExecution.test.ts",
      receiptId: "receipt-1",
      verifierRole: "reviewer",
      recordedAt: "2026-11-24T00:00:00.000Z",
    };
    const decodedEvidence = decodeEvidence(evidence);
    expect(decodedEvidence).toEqual(evidence);
    expect(decodeEvidence(encodeEvidence(decodedEvidence))).toEqual(evidence);

    const delegatedReceiptId =
      "rcpt_node:delegated-task:command%3Amcp%3Aaaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa%3Adelegate-task%3Abbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    expect(delegatedReceiptId.length).toBeGreaterThan(128);
    const delegatedReceiptEvidence = { ...evidence, receiptId: delegatedReceiptId };
    expect(decodeEvidence(delegatedReceiptEvidence)).toEqual(delegatedReceiptEvidence);
    expect(VERIFICATION_EVIDENCE_KINDS).toHaveLength(8);

    const item = decodeItem({
      id: "w1-contracts",
      text: "Define adaptive execution contracts",
      status: "blocked",
      owner: "Coder",
      parentId: "wave-1",
      discoveredFromId: "audit-1",
      blockedReason: "Waiting on schema approval",
      failureReason: "Previous run failed typecheck",
      verificationEvidence: [evidence],
    });
    expect(item.status).toBe("blocked");
    expect(item.parentId).toBe("wave-1");
    expect(item.discoveredFromId).toBe("audit-1");
    expect(item.verificationEvidence).toEqual([evidence]);
  });

  it("round-trips LessonDistillationStatus and rejects invalid literals", () => {
    const decodeDistillation = Schema.decodeUnknownSync(LessonDistillationStatus);
    const encodeDistillation = Schema.encodeSync(LessonDistillationStatus);

    expect(LESSON_DISTILLATION_STATUSES).toEqual([
      "not_required",
      "required",
      "distilled",
      "waived_non_constraint",
    ]);

    for (const status of LESSON_DISTILLATION_STATUSES) {
      const decoded = decodeDistillation(status);
      expect(decoded).toBe(status);
      expect(encodeDistillation(decoded)).toBe(status);
    }

    expect(() => decodeDistillation("pending")).toThrow();
    expect(() => decodeDistillation("")).toThrow();
  });

  it("round-trips ExecutionTelemetrySnapshot and extended OrchestrationV2ThreadScratchpad", () => {
    const telemetry = {
      ...EMPTY_EXECUTION_TELEMETRY_SNAPSHOT,
      inputTokens: 12_500,
      cachedInputTokens: 8_000,
      outputTokens: 3_200,
      reasoningTokens: 1_100,
      contextInjectionBytes: 4_096,
      mcpToolCallCount: 9,
      agentCommunicationBytes: 2_048,
      repeatedFileReadCount: 1,
      deduplicatedReadCount: 5,
      durationMs: 14_250,
      verificationPassCount: 3,
      verificationFailCount: 1,
      recoveryCount: 1,
      estimatedCostUsd: 0.145,
      directTokens: 13_900,
      coordinationOverheadTokens: 1_800,
    };
    expect(decodeTelemetry(encodeTelemetry(decodeTelemetry(telemetry)))).toEqual(telemetry);

    const decision = decodeDecision({
      requestedMode: "auto",
      resolvedMode: "hybrid",
      rationaleSummary: "Escalated to hybrid for multi-file contract changes with verification.",
      reasonCodes: ["multi_file_scope", "cross_surface_parity"],
      activatedCapabilities: ["scratchpad", "checklist", "team", "review"],
      recommendedRoles: ["architect", "implementer", "reviewer"],
      releasedRoles: ["researcher"],
      maxParallelAgents: 4,
      usageSaverMode: "balanced",
      signals: {
        complexityScore: 0.72,
        riskScore: 0.6,
        uncertaintyScore: 0.35,
        estimatedFileCount: 6,
        estimatedStepCount: 6,
        workspaceRootCount: 1,
        parallelizableWorkstreams: 2,
        requiresCrossSurfaceParity: true,
        requiresIndependentVerification: true,
        hasSecuritySensitiveScope: false,
        hasExistingScratchpadState: true,
        hasExistingChecklistState: true,
        promptCharCount: 1_850,
        detectedDomains: ["contracts", "orchestration"],
        complexityTier: "complex",
        riskLevel: "medium",
      },
      decidedAt: "2026-11-24T00:00:00.000Z",
    });

    const transition = decodeTransition({
      fromMode: "augmented",
      toMode: "hybrid",
      direction: "escalate",
      rationaleSummary: "Added independent review after detecting contract schema changes.",
      reasonCodes: ["contract_surface_change"],
      activatedCapabilities: ["team", "review"],
      deactivatedCapabilities: [],
      releasedRoles: [],
      transitionedAt: "2026-11-24T00:02:00.000Z",
      turnId: "turn-2",
    });

    const entry = decodeEntry({
      text: "Verified legacy replay compatibility",
      author: "Coder",
      heading: "Replay check",
      structured: true,
      metadata: {
        id: "entry-replay",
        kind: "verified_fact",
        scope: "task",
        verified: true,
        version: 1,
      },
    });

    const scratchpad = {
      teamThreadId: ThreadId.make("thread-adaptive-1"),
      exists: true,
      notes: "Verified legacy replay compatibility",
      checklist: [
        {
          id: "w1-contracts",
          text: "Ship adaptive contracts",
          status: "failed" as const,
          failureReason: "Pending verification",
        },
      ],
      entries: [entry],
      adaptiveDecision: decision,
      modeTransitions: [transition],
      telemetry,
    };

    const decoded = decodeScratchpad(scratchpad);
    expect(decodeScratchpad(encodeScratchpad(decoded))).toEqual(decoded);
    expect(decoded.entries?.[0]?.metadata?.kind).toBe("verified_fact");
    expect(decoded.adaptiveDecision?.resolvedMode).toBe("hybrid");
    expect(decoded.modeTransitions?.[0]?.direction).toBe("escalate");
    expect(decoded.telemetry?.coordinationOverheadTokens).toBe(1_800);
  });
});

describe("SPECIALIST_AGENT_ROLES, ServerSettings, and UsageProviderKind", () => {
  const decodeServerSettings = Schema.decodeUnknownSync(ServerSettings);
  const decodeServerSettingsPatch = Schema.decodeUnknownSync(ServerSettingsPatch);
  const decodeUsageProvider = Schema.decodeUnknownSync(UsageProviderKind);
  const encodeUsageProvider = Schema.encodeSync(UsageProviderKind);

  it("exports specialist role presets alongside DEFAULT_AGENT_ROLES without duplicate IDs", () => {
    const defaultIds = DEFAULT_AGENT_ROLES.map((role) => role.id);
    expect(defaultIds).toEqual(["orchestrator", "planner", "coder", "reviewer"]);

    const specialistIds = SPECIALIST_AGENT_ROLES.map((role) => role.id);
    expect(specialistIds).toEqual([
      "architect",
      "researcher",
      "implementer",
      "debugger",
      "security-reviewer",
      "test-engineer",
      "performance-specialist",
      "integration-specialist",
    ]);

    const allIds = ALL_BUILT_IN_AGENT_ROLES.map((role) => role.id);
    expect(new Set(allIds).size).toBe(allIds.length);
    expect(allIds).toEqual(expect.arrayContaining(["designer", "inspector"]));
    for (const requiredSpecialistId of SPECIALIST_AGENT_ROLE_IDS) {
      expect(allIds).toContain(requiredSpecialistId);
    }
    for (const role of SPECIALIST_AGENT_ROLES) {
      expect(role.prompt).toBeDefined();
      expect((role.prompt ?? "").length).toBeLessThanOrEqual(2_000);
      expect(role.prompt).not.toContain("\u2014");
    }
  });

  it("updates the persisted Performance Inspector preset without replacing custom briefs", () => {
    const legacy = {
      id: "performance-specialist",
      label: "Performance Specialist",
      prompt:
        "Team Performance Specialist. Analyze hot paths, algorithmic complexity, memory churn, token overhead, and unnecessary I/O or renders. Propose or implement measured optimizations with before/after evidence and scoped eccode.ec_verify checks.",
    };
    const previousInspector = {
      id: "performance-specialist",
      label: "Performance Inspector",
      prompt:
        "Team Performance Inspector (read-only). Profile hot paths, renders, queries, and bundles. Report measured bottlenecks, reproduction steps, and recommended fixes. Never edit source files.",
    };
    const saved = { ...legacy, routineModelSelection: null };
    const savedPreviousInspector = { ...previousInspector, routineModelSelection: null };
    const custom = { ...legacy, label: "Custom Profiler", prompt: "Profile only the renderer." };
    const preset = SPECIALIST_AGENT_ROLES.find((role) => role.id === legacy.id);

    expect(preset).toMatchObject({
      id: legacy.id,
      label: "Performance Inspector",
      prompt: expect.stringMatching(
        /read-only inspector role.*reported hot path.*Label unmeasured findings as hypotheses\..*Leave source files and build state untouched\./s,
      ),
    });
    expect(decodeServerSettings({ agentRoles: [saved] }).agentRoles).toEqual([
      { ...preset, routineModelSelection: null },
    ]);
    expect(decodeServerSettings({ agentRoles: [savedPreviousInspector] }).agentRoles).toEqual([
      { ...preset, routineModelSelection: null },
    ]);
    expect(decodeServerSettings({ agentRoles: [custom] }).agentRoles).toEqual([custom]);
  });

  it("decodes legacy ServerSettings without adaptive fields and round-trips project overrides", () => {
    const legacy = decodeServerSettings({});
    expect(legacy.adaptiveExecution).toEqual(DEFAULT_ADAPTIVE_EXECUTION_SETTINGS);
    expect(legacy.usageSaver).toEqual(DEFAULT_USAGE_SAVER_SETTINGS);
    expect(DEFAULT_SERVER_SETTINGS.adaptiveExecution).toEqual(DEFAULT_ADAPTIVE_EXECUTION_SETTINGS);
    expect(DEFAULT_SERVER_SETTINGS.usageSaver).toEqual(DEFAULT_USAGE_SAVER_SETTINGS);
    expect(PROJECT_SCOPED_SERVER_SETTING_KEYS).toContain("adaptiveExecution");
    expect(PROJECT_SCOPED_SERVER_SETTING_KEYS).toContain("usageSaver");

    const projectId = ProjectId.make("project-adaptive");
    const patch = decodeServerSettingsPatch({
      adaptiveExecution: {
        executionMode: "team",
      },
      usageSaver: {
        mode: "efficiency-first",
      },
      projectSettingsOverrides: {
        [projectId]: {
          adaptiveExecution: {
            executionMode: "augmented",
          },
          usageSaver: {
            mode: "maximum-verification",
          },
        },
      },
    });
    expect(patch.adaptiveExecution?.executionMode).toBe("team");
    expect(patch.usageSaver?.mode).toBe("efficiency-first");
    expect(patch.projectSettingsOverrides?.[projectId]?.adaptiveExecution?.executionMode).toBe(
      "augmented",
    );
    expect(patch.projectSettingsOverrides?.[projectId]?.usageSaver?.mode).toBe(
      "maximum-verification",
    );
  });

  it.each(["kiro", "fx", "acpRegistry", "claude", "codex"] as const)(
    "round-trips UsageProviderKind %s",
    (provider) => {
      const decoded = decodeUsageProvider(provider);
      expect(decoded).toBe(provider);
      expect(encodeUsageProvider(decoded)).toBe(provider);
    },
  );
});
