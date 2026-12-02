import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import {
  CheckpointScopeId,
  ContextTransferId,
  DEFAULT_ADAPTIVE_EXECUTION_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  DEFAULT_USAGE_SAVER_SETTINGS,
  EventId,
  IDLE_COMPACTION_TEXT,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
  type AdaptiveExecutionDecision,
  type AdaptiveExecutionSettings,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
  type UsageSaverSettings,
} from "@egresscode/contracts";
import { resolveAdaptiveContextByteBudget } from "@egresscode/provider-core/adaptiveRouter";
import * as IdAllocator from "@egresscode/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@egresscode/provider-core/server/ProviderAdapter";
import { utf8ByteLength } from "@egresscode/shared/scratchpad";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, it, vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import {
  CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
  buildCodexAdditionalContext,
  buildCodexDeveloperInstructionsPrompt,
} from "../provider/CodexDeveloperInstructions.ts";
import * as ProviderAuthService from "../provider/ProviderAuthService.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  mutateTeamChecklist,
  mutateTeamScratchpad,
  readTeamScratchpad,
  recordAdaptiveStateToScratchpadStore,
  teamScratchpadScope,
} from "../teamScratchpadStore.ts";
import * as ProviderUsageAnalytics from "../telemetry/ProviderUsageAnalytics.ts";
import * as ContextHandoffService from "./ContextHandoffService.ts";
import * as EventSink from "./EventSink.ts";
import * as ExecutionTelemetryMonitor from "./ExecutionTelemetryMonitor.ts";
import * as IdleCompactionService from "./IdleCompactionService.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderTurnStart from "./ProviderTurnStartService.ts";
import * as RunExecutionService from "./RunExecutionService.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";

const DEFAULT_TEST_CAPABILITIES: OrchestrationV2ProviderCapabilities = {
  sessions: {
    supportsMultipleProviderThreadsPerSession: true,
    supportsModelSwitchInSession: true,
    supportsProviderSwitchingViaHandoff: true,
    supportsRuntimeModeSwitchInSession: true,
    pendingRequestsSurviveRestart: false,
  },
  threads: {
    canCreateEmptyThread: true,
    canReadThreadSnapshot: true,
    canRollbackThread: false,
    canForkThread: false,
    canForkFromTurn: false,
    canForkFromSubagentThread: false,
    exposesNativeThreadId: true,
  },
  turns: {
    supportsNativeGoals: false,
    exposesNativeTurnId: true,
    emitsTurnStarted: true,
    emitsTurnCompleted: true,
    supportsInterrupt: true,
    supportsActiveSteering: false,
    supportsSteeringByInterruptRestart: true,
    supportsQueuedMessages: false,
    terminalStatusQuality: "strong",
  },
  streaming: {
    streamsAssistantText: true,
    streamsReasoning: false,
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
    supportsDynamicToolCallbacks: false,
  },
  approvals: {
    supportsCommandApproval: false,
    supportsFileReadApproval: false,
    supportsFileChangeApproval: false,
    supportsApplyPatchApproval: false,
    approvalsHaveNativeRequestIds: false,
    approvalCallbacksAreLiveOnly: false,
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
    maxRecommendedHandoffChars: null,
  },
  checkpointing: {
    appCanCheckpointFilesystem: true,
    supportsNestedCheckpointScopes: false,
    providerCanRollbackConversation: false,
    providerRollbackReturnsSnapshot: false,
    providerCanReadConversationSnapshot: false,
  },
  identity: {
    nativeThreadIds: "strong",
    nativeTurnIds: "strong",
    nativeItemIds: "strong",
    nativeRequestIds: "strong",
  },
  runtimePolicy: {
    enforcement: "native",
  },
  adaptiveExecution: {
    supportsCompaction: true,
    defaultContextWindowTokens: 200_000,
    supportsNativeTaskManagement: false,
    supportsStructuredOutput: true,
    supportsReasoningEffort: true,
    supportsCostTelemetry: true,
    maxConcurrentSubagents: 4,
  },
};

function makeAppThread(input: {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly providerInstanceId: ProviderInstanceId;
  readonly providerThreadId: ProviderThreadId;
  readonly now: DateTime.Utc;
}): OrchestrationV2AppThread {
  return {
    createdBy: "user",
    creationSource: "web",
    id: input.threadId,
    projectId: input.projectId,
    title: "Adaptive routing test thread",
    providerInstanceId: input.providerInstanceId,
    modelSelection: { instanceId: input.providerInstanceId, model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: input.providerThreadId,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: input.threadId,
    },
    forkedFrom: null,
    historyOrigin: "native",
    archivedAt: null,
    settledAt: null,
    settledOverride: null,
    snoozedUntil: null,
    lastVisitedAt: null,
    deletedAt: null,
    createdAt: input.now,
    updatedAt: input.now,
  };
}

function makeThreadShell(input: {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly providerInstanceId: ProviderInstanceId;
  readonly providerThreadId: ProviderThreadId;
  readonly now: DateTime.Utc;
}): OrchestrationV2ThreadShell {
  return {
    ...makeAppThread(input),
    latestRunId: null,
    activeRunId: null,
    status: "idle",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: input.now,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
  };
}

interface AdaptiveTurnHarnessOptions {
  readonly stateDir: string;
  readonly workspaceRoot: string;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly threadId?: ThreadId;
  readonly prompt: string;
  readonly adaptiveExecution?: Partial<AdaptiveExecutionSettings>;
  readonly usageSaver?: Partial<UsageSaverSettings>;
  readonly turnIndex?: 1 | 2 | 3;
  readonly firstPrompt?: string;
  readonly nativeThreadId?: string;
  readonly contextUsage?: {
    readonly usedTokens: number;
    readonly maxTokens: number;
  };
  readonly modelContextWindow?: number;
  readonly adapterRegistryLayer?: Layer.Layer<ProviderAdapterRegistry.ProviderAdapterRegistryV2>;
  readonly telemetryMonitor?: ExecutionTelemetryMonitor.ExecutionTelemetryMonitor["Service"];
  readonly hasLaunchAssignments?: boolean;
  readonly teamSlot?: string | null;
}

function makeAdaptiveTurnHarness(options: AdaptiveTurnHarnessOptions) {
  const now = DateTime.makeUnsafe("2026-04-01T12:00:00.000Z");
  const threadId = options.threadId ?? ThreadId.make("thread-adaptive-test");
  const projectId = ProjectId.make("project-adaptive-test");
  const providerInstanceId = ProviderInstanceId.make("codex");
  const providerSessionId = ProviderSessionId.make("session-adaptive-test");
  const providerThreadId = ProviderThreadId.make("provider-thread-adaptive-test");
  const checkpointScopeId = CheckpointScopeId.make("checkpoint-adaptive-test");
  const turnIndex = options.turnIndex ?? 1;
  const runId = RunId.make(`run-adaptive-${turnIndex}`);
  const rootNodeId = NodeId.make(`node-adaptive-${turnIndex}`);
  const attemptId = RunAttemptId.make(`attempt-adaptive-${turnIndex}`);
  const messageId = MessageId.make(`msg-adaptive-${turnIndex}`);

  const providerSession: OrchestrationV2ProviderSession = {
    id: providerSessionId,
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId,
    status: "ready",
    cwd: options.workspaceRoot,
    model: "gpt-5.4",
    capabilities: DEFAULT_TEST_CAPABILITIES,
    createdAt: now,
    updatedAt: now,
    lastError: null,
  };

  const nativeThreadRef =
    options.nativeThreadId !== undefined
      ? {
          driver: ProviderDriverKind.make("codex"),
          nativeId: options.nativeThreadId,
          strength: "strong" as const,
        }
      : null;

  const providerThread: OrchestrationV2ThreadProjection["providerThreads"][number] = {
    id: providerThreadId,
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId,
    providerSessionId,
    appThreadId: threadId,
    ownerNodeId: null,
    nativeThreadRef,
    nativeConversationHeadRef: null,
    ...(options.contextUsage === undefined
      ? {}
      : {
          contextUsage: {
            usedTokens: options.contextUsage.usedTokens,
            maxTokens: options.contextUsage.maxTokens,
          },
        }),
    status: nativeThreadRef === null ? "not_loaded" : "idle",
    firstRunOrdinal: 1,
    lastRunOrdinal: turnIndex,
    handoffIds: [],
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
  };

  const currentRun: OrchestrationV2ThreadProjection["runs"][number] = {
    id: runId,
    threadId,
    ordinal: turnIndex,
    providerInstanceId,
    providerThreadId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
    userMessageId: messageId,
    rootNodeId,
    activeAttemptId: attemptId,
    status: "starting",
    requestedAt: now,
    startedAt: null,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  };

  const currentMessage: OrchestrationV2ThreadProjection["messages"][number] = {
    id: messageId,
    threadId,
    runId,
    nodeId: rootNodeId,
    role: "user",
    text: options.prompt,
    attachments: [],
    streaming: false,
    createdBy: "user",
    creationSource: "web",
    ...(options.teamSlot !== undefined ? { teamSlot: options.teamSlot } : {}),
    createdAt: now,
    updatedAt: now,
  };

  const previousRuns: Array<OrchestrationV2ThreadProjection["runs"][number]> = [];
  const previousAttempts: Array<OrchestrationV2ThreadProjection["attempts"][number]> = [];
  const previousTurns: Array<OrchestrationV2ThreadProjection["providerTurns"][number]> = [];
  const previousMessages: Array<OrchestrationV2ThreadProjection["messages"][number]> = [];

  for (let ordinal = 1; ordinal < turnIndex; ordinal++) {
    const prevRunId = RunId.make(`run-adaptive-${ordinal}`);
    const prevAttemptId = RunAttemptId.make(`attempt-adaptive-${ordinal}`);
    const prevMsgId = MessageId.make(`msg-adaptive-${ordinal}`);
    const prevNodeId = NodeId.make(`node-adaptive-${ordinal}`);
    previousRuns.push({
      ...currentRun,
      id: prevRunId,
      ordinal,
      userMessageId: prevMsgId,
      rootNodeId: prevNodeId,
      activeAttemptId: prevAttemptId,
      status: "completed",
      startedAt: now,
      completedAt: now,
    });
    previousAttempts.push({
      id: prevAttemptId,
      runId: prevRunId,
      rootNodeId: prevNodeId,
      attemptOrdinal: 1,
      providerInstanceId,
      providerThreadId,
      providerTurnId: ProviderTurnId.make(`turn-adaptive-${ordinal}`),
      ...(options.nativeThreadId !== undefined ? { nativeThreadId: options.nativeThreadId } : {}),
      reason: "initial",
      status: "completed",
      startedAt: now,
      completedAt: now,
    });
    previousTurns.push({
      id: ProviderTurnId.make(`turn-adaptive-${ordinal}`),
      providerThreadId,
      nodeId: prevNodeId,
      runAttemptId: prevAttemptId,
      ordinal,
      nativeTurnRef: null,
      status: "completed",
      ...(ordinal === turnIndex - 1 && options.contextUsage !== undefined
        ? {
            tokenUsage: {
              usedTokens: options.contextUsage.usedTokens,
              maxTokens: options.contextUsage.maxTokens,
              updatedAt: DateTime.formatIso(now),
            },
          }
        : {}),
      startedAt: now,
      completedAt: now,
    });
    previousMessages.push({
      ...currentMessage,
      id: prevMsgId,
      runId: prevRunId,
      nodeId: prevNodeId,
      text: ordinal === 1 ? (options.firstPrompt ?? "Initial prompt") : `Follow-up ${ordinal}`,
    });
  }

  const baseAppThread = makeAppThread({
    threadId,
    projectId,
    providerInstanceId,
    providerThreadId,
    now,
  });
  const threadShell = makeThreadShell({
    threadId,
    projectId,
    providerInstanceId,
    providerThreadId,
    now,
  });
  const appThread: OrchestrationV2AppThread = {
    ...baseAppThread,
    ...(options.hasLaunchAssignments === true
      ? {
          agentRoleAssignments: {
            orchestrator: { instanceId: providerInstanceId, model: "gpt-5.4" },
          },
        }
      : {}),
  };

  let projection: OrchestrationV2ThreadProjection = {
    thread: appThread,
    runs: [...previousRuns, currentRun],
    attempts: [
      ...previousAttempts,
      {
        id: attemptId,
        runId,
        rootNodeId,
        attemptOrdinal: 1,
        providerInstanceId,
        providerThreadId,
        providerTurnId: null,
        reason: "initial",
        status: "pending",
        startedAt: null,
        completedAt: null,
      },
    ],
    nodes: [
      {
        id: rootNodeId,
        threadId,
        runId,
        parentNodeId: null,
        rootNodeId,
        kind: "root_turn",
        status: "pending",
        countsForRun: true,
        providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId,
        startedAt: null,
        completedAt: null,
      },
    ],
    providerThreads: [providerThread],
    messages: [...previousMessages, currentMessage],
    checkpointScopes: [
      {
        id: checkpointScopeId,
        threadId,
        runId,
        nodeId: rootNodeId,
        parentScopeId: null,
        providerThreadId,
        kind: "root_run",
        ordinalWithinParent: 0,
        advancesAppRunCount: true,
        cwd: options.workspaceRoot,
        createdAt: now,
      },
    ],
    providerSessions: [providerSession],
    providerTurns: previousTurns,
    contextHandoffs: [],
    contextTransfers: [],
    turnItems: [],
    visibleTurnItems: [],
    runtimeRequests: [],
    subagents: [],
    plans: [],
    checkpoints: [],
    updatedAt: now,
  };

  const startedTurns: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
  const ensureThread = vi.fn(() =>
    Effect.succeed({
      ...providerThread,
      nativeThreadRef: {
        driver: ProviderDriverKind.make("codex"),
        nativeId: options.nativeThreadId ?? "native-ensured-thread",
        strength: "strong" as const,
      },
    }),
  );
  const resumeThread = vi.fn(() => Effect.succeed(providerThread));
  const startTurn = vi.fn((turnInput: ProviderAdapter.ProviderAdapterV2TurnInput) =>
    Effect.sync(() => {
      startedTurns.push(turnInput);
    }),
  );

  const adaptiveSettings: AdaptiveExecutionSettings = {
    ...DEFAULT_ADAPTIVE_EXECUTION_SETTINGS,
    ...options.adaptiveExecution,
    capabilities: {
      ...DEFAULT_ADAPTIVE_EXECUTION_SETTINGS.capabilities,
      ...options.adaptiveExecution?.capabilities,
    },
    usageSaver: {
      ...DEFAULT_USAGE_SAVER_SETTINGS,
      ...options.adaptiveExecution?.usageSaver,
      ...options.usageSaver,
    },
  };
  const usageSaverSettings: UsageSaverSettings = {
    ...DEFAULT_USAGE_SAVER_SETTINGS,
    ...options.usageSaver,
  };

  const telemetryLayer =
    options.telemetryMonitor !== undefined
      ? Layer.succeed(ExecutionTelemetryMonitor.ExecutionTelemetryMonitor, options.telemetryMonitor)
      : ExecutionTelemetryMonitor.ExecutionTelemetryMonitorLive;

  const baseDeps = Layer.mergeAll(
    Layer.succeed(FileSystem.FileSystem, options.fileSystem),
    Layer.succeed(Path.Path, options.path),
    Layer.mock(ServerConfig.ServerConfig)({
      stateDir: options.stateDir,
      worktreesDir: options.path.join(options.stateDir, "worktrees"),
    } as ServerConfig.ServerConfig["Service"]),
    ServerSettings.layerTest({
      ...DEFAULT_SERVER_SETTINGS,
      adaptiveExecution: adaptiveSettings,
      usageSaver: usageSaverSettings,
    }),
    telemetryLayer,
    ...(options.adapterRegistryLayer !== undefined ? [options.adapterRegistryLayer] : []),
    Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadShell: () => Effect.succeed(threadShell),
    }),
    Layer.mock(ContextHandoffService.ContextHandoffServiceV2)({}),
    Layer.mock(EventSink.EventSinkV2)({
      writeIfRunCurrent: ({ events: incoming }) =>
        Effect.sync(() => {
          for (const event of incoming) {
            projection = ProjectionStore.applyToProjection(projection, event);
          }
          return { committed: true, sequence: 1, storedEvents: [] };
        }),
      write: ({ events: incoming }) =>
        Effect.sync(() => {
          for (const event of incoming) {
            projection = ProjectionStore.applyToProjection(projection, event);
          }
          return [];
        }),
    }),
    IdAllocator.layer,
    Layer.mock(TurnItemPositionStore.TurnItemPositionStoreV2)({
      allocate: () => Effect.succeed(1),
    }),
    Layer.mock(GitWorkflow.GitWorkflowService)({}),
    Layer.mock(ProjectService.ProjectService)({
      getById: () =>
        Effect.succeedSome({
          id: projectId,
          workspaceRoot: options.workspaceRoot,
        } as never),
    }),
    Layer.mock(ProjectionStore.ProjectionStoreV2)({
      getThread: () => Effect.succeed(projection.thread),
      getThreadShell: () => Effect.succeed(threadShell),
      getThreadRecords: () => Effect.succeed(projection),
      getTurnStartContext: () =>
        Effect.succeed({
          ...projection,
          hasConversation: previousMessages.length > 0,
        }),
      getRuntimeRecoveryProjection: () =>
        Effect.succeed({
          ...projection,
          hasConversation: previousMessages.length > 0,
        }),
      getRun: (_tid, id) => Effect.succeed(projection.runs.find((c) => c.id === id)),
      getTurnStartHistory: () => Effect.succeed([]),
    }),
    Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
      open: () =>
        Effect.succeed({
          driver: ProviderDriverKind.make("codex"),
          providerSession,
          ensureThread,
          resumeThread,
          startTurn,
          ...(options.modelContextWindow !== undefined
            ? { getModelContextWindow: () => options.modelContextWindow }
            : {}),
        } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime),
      get: () => Effect.succeedNone,
    }),
    Layer.mock(ProviderAuthService.ProviderAuthService)({
      tryHandlePromptCommand: () => Effect.succeed(false),
    }),
    Layer.mock(RunExecutionService.RunExecutionServiceV2)({
      startRootRun: (runInput) =>
        runInput.session
          .startTurn({
            providerThread: runInput.providerThread,
            runId: runInput.run.id,
            nodeId: runInput.rootNode.id,
            attemptId: runInput.attemptId,
            modelSelection: runInput.run.modelSelection,
            runtimePolicy: {
              cwd: options.workspaceRoot,
              runtimeMode: "full-access",
              maxRuntimeMode: "full-access",
              interactionMode: "default",
              env: {},
            },
            message: runInput.message,
            ...(runInput.adaptiveInstructions === undefined
              ? {}
              : { adaptiveInstructions: runInput.adaptiveInstructions }),
          } as unknown as ProviderAdapter.ProviderAdapterV2TurnInput)
          .pipe(Effect.orDie),
      forkBaseline: () => Effect.succeed(Effect.void),
    }),
    Layer.succeed(ProviderUsageAnalytics.ProviderTurnAnalytics, {
      runStarted: () => Effect.void,
      turnCompleted: () => Effect.void,
      runSettled: () => Effect.void,
    }),
    Layer.mock(RuntimePolicy.RuntimePolicyV2)({
      resolve: () =>
        Effect.succeed({
          cwd: options.workspaceRoot,
          runtimeMode: "full-access",
          maxRuntimeMode: "full-access",
          interactionMode: "default",
          env: {},
        }),
    }),
  );

  const layer = ProviderTurnStart.layer.pipe(Layer.provideMerge(baseDeps));

  return {
    layer,
    threadId,
    projectId,
    runId,
    providerThreadId,
    startedTurns,
    ensureThread,
    resumeThread,
    startTurn,
  };
}

describe("CodexDeveloperInstructions adaptive instruction injection", () => {
  it("includes ec_code_tools when enabled and omits team delegation bloat in Mode A (native)", () => {
    const context = buildCodexAdditionalContext(
      { model: "gpt-5.4", reasoningEffort: "medium" },
      { browser: true, device: true },
      false,
      {
        resolvedExecutionMode: "native",
        activatedCapabilities: [],
      },
    );

    expect(context["ec_code_tools"]?.value).toContain("## Egress Code browser");
    expect(context["ec_code_tools"]?.value).toContain("## Egress Code devices");
    const combined = Object.values(context)
      .map((entry) => entry.value)
      .join("\n");
    expect(combined).toContain("ec_scratchpad");
    expect(combined).toContain("ec_checklist");
    expect(combined).not.toContain("delegate_task");
    expect(combined).not.toContain("orchestrator_capabilities");
    expect(combined).not.toContain("Teammates are pre-resolved");

    for (const entry of Object.values(context)) {
      expect(Buffer.byteLength(entry.value, "utf8")).toBeLessThanOrEqual(
        CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
      );
    }

    const systemPrompt = buildCodexDeveloperInstructionsPrompt({
      hasEcMcp: true,
      hasDeviceTools: true,
      adaptive: {
        resolvedExecutionMode: "native",
        activatedCapabilities: [],
      },
    });
    expect(systemPrompt ?? "").toContain("ec_scratchpad");
    expect(systemPrompt ?? "").toContain("ec_checklist");
    expect(systemPrompt ?? "").not.toContain("delegate_task");
  });

  it("selectively injects Mode B capabilities and enforces independent reviewer mandate", () => {
    const scratchpadOnly = buildCodexAdditionalContext({ model: "gpt-5.4" }, false, false, {
      resolvedExecutionMode: "augmented",
      activatedCapabilities: ["scratchpad"],
    });
    const scratchpadText = Object.values(scratchpadOnly)
      .map((entry) => entry.value)
      .join("\n");
    expect(scratchpadText).toContain("ec_scratchpad");
    expect(scratchpadText).not.toContain("ec_checklist");

    const checklistOnly = buildCodexAdditionalContext({ model: "gpt-5.4" }, false, false, {
      resolvedExecutionMode: "augmented",
      activatedCapabilities: ["checklist"],
    });
    const checklistText = Object.values(checklistOnly)
      .map((entry) => entry.value)
      .join("\n");
    expect(checklistText).toContain("ec_checklist");
    expect(checklistText).not.toContain("ec_scratchpad");

    const reviewerDecision: AdaptiveExecutionDecision = {
      requestedMode: "auto",
      resolvedMode: "team",
      rationaleSummary: "Multi-domain task with review gate.",
      reasonCodes: ["high_risk_independent_verification"],
      activatedCapabilities: ["scratchpad", "checklist", "team", "review"],
      recommendedRoles: ["implementer", "reviewer"],
      maxParallelAgents: 2,
      usageSaverMode: "balanced",
      signals: {
        complexityScore: 0.72,
        riskScore: 0.8,
        uncertaintyScore: 0.35,
        estimatedFileCount: 4,
        estimatedStepCount: 6,
        workspaceRootCount: 1,
        parallelizableWorkstreams: 2,
        requiresCrossSurfaceParity: false,
        requiresIndependentVerification: true,
        hasSecuritySensitiveScope: true,
        hasExistingScratchpadState: false,
        hasExistingChecklistState: false,
        promptCharCount: 120,
      },
      decidedAt: "2026-04-01T12:00:00.000Z",
    };
    const reviewerOptions = ProviderTurnStart.adaptiveInstructionOptionsFromDecision(
      reviewerDecision,
      "security-reviewer",
    );
    expect(reviewerOptions.isIndependentReviewer).toBe(true);

    const reviewerContext = buildCodexAdditionalContext({ model: "gpt-5.4" }, false, true, {
      ...reviewerOptions,
      delegatedRole: "security-reviewer",
    });
    const reviewerText = Object.values(reviewerContext)
      .map((entry) => entry.value)
      .join("\n");
    expect(reviewerText.toLowerCase()).toContain("independent");
    for (const entry of Object.values(reviewerContext)) {
      expect(Buffer.byteLength(entry.value, "utf8")).toBeLessThanOrEqual(
        CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
      );
    }
  });
});

describe("ProviderTurnStartService adaptive turn routing", () => {
  effectIt.effect(
    "Mode A (native): zero team-state injection, no scratchpad files, and 0 contextInjectionBytes",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "ec-adaptive-a-" });
        const stateDir = path.join(tempDir, "state");
        const workspaceRoot = path.join(tempDir, "workspace");
        yield* fileSystem.makeDirectory(stateDir, { recursive: true });
        yield* fileSystem.makeDirectory(workspaceRoot, { recursive: true });

        const harness = makeAdaptiveTurnHarness({
          stateDir,
          workspaceRoot,
          fileSystem,
          path,
          prompt: "Fix typo in README",
          adaptiveExecution: { executionMode: "auto" },
        });

        const snapshot = yield* Effect.gen(function* () {
          const service = yield* ProviderTurnStart.ProviderTurnStartServiceV2;
          const telemetry = yield* ExecutionTelemetryMonitor.ExecutionTelemetryMonitor;
          yield* service.start({ threadId: harness.threadId, runId: harness.runId });
          return yield* telemetry.getSnapshot(String(harness.threadId));
        }).pipe(Effect.provide(harness.layer));

        expect(harness.startedTurns).toHaveLength(1);
        expect(harness.startedTurns[0]!.message.text).toBe("Fix typo in README");
        expect(harness.startedTurns[0]!.message.text).not.toContain("<preinjected_team_state");
        expect(harness.startedTurns[0]!.message.text).not.toContain(
          "<preinjected_workspace_context",
        );
        expect(snapshot.contextInjectionBytes).toBe(0);
        expect(snapshot.coordinationOverheadTokens).toBe(0);

        const scratchpadRootExists = yield* fileSystem.exists(path.join(stateDir, "scratchpads"));
        expect(scratchpadRootExists).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  effectIt.effect(
    "Mode B (augmented): selectively activates Scratchpad-only or Checklist-only within UsageSaver byte budgets",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "ec-adaptive-b-" });
        const stateDir = path.join(tempDir, "state");
        const workspaceRoot = path.join(tempDir, "workspace");
        yield* fileSystem.makeDirectory(stateDir, { recursive: true });
        yield* fileSystem.makeDirectory(workspaceRoot, { recursive: true });

        const threadId = ThreadId.make("thread-adaptive-b");
        const serverConfigLayer = Layer.mock(ServerConfig.ServerConfig)({
          stateDir,
          worktreesDir: path.join(stateDir, "worktrees"),
        } as ServerConfig.ServerConfig["Service"]);

        // Seed both scratchpad notes and checklist items before Turn 1.
        yield* Effect.gen(function* () {
          const scope = yield* teamScratchpadScope(threadId);
          yield* mutateTeamScratchpad(scope, {
            action: "append",
            heading: "Architecture decision",
            note: "Use incremental parser in src/parser.ts to avoid regressions.",
            kind: "decision",
            scope: "team",
            verified: true,
          });
          yield* mutateTeamChecklist(scope, {
            action: "add_item",
            id: "step-1",
            text: "Update parser AST handling for streaming tokens",
            status: "in_progress",
            owner: "coder",
          });
        }).pipe(Effect.provide(serverConfigLayer));

        // 1) Scratchpad-only
        const scratchpadHarness = makeAdaptiveTurnHarness({
          stateDir,
          workspaceRoot,
          fileSystem,
          path,
          threadId,
          prompt: "Inspect parser streaming behavior",
          adaptiveExecution: {
            executionMode: "augmented",
            capabilities: {
              scratchpadPolicy: "enabled",
              checklistPolicy: "disabled",
              teamPolicy: "disabled",
            },
          },
          usageSaver: { mode: "efficiency-first" },
        });

        const scratchpadSnapshot = yield* Effect.gen(function* () {
          const service = yield* ProviderTurnStart.ProviderTurnStartServiceV2;
          const telemetry = yield* ExecutionTelemetryMonitor.ExecutionTelemetryMonitor;
          yield* service.start({
            threadId: scratchpadHarness.threadId,
            runId: scratchpadHarness.runId,
          });
          return yield* telemetry.getSnapshot(String(threadId));
        }).pipe(Effect.provide(scratchpadHarness.layer));

        const scratchpadPrompt = scratchpadHarness.startedTurns[0]!.message.text;
        expect(scratchpadPrompt).toContain('<preinjected_team_state mode="augmented"');
        expect(scratchpadPrompt).toContain("incremental parser");
        expect(scratchpadPrompt).not.toContain("Update parser AST handling for streaming tokens");
        expect(scratchpadSnapshot.contextInjectionBytes).toBeGreaterThan(0);

        const efficiencyBudget = resolveAdaptiveContextByteBudget({
          resolvedMode: "augmented",
          activatedCapabilities: ["scratchpad"],
          usageSaver: { ...DEFAULT_USAGE_SAVER_SETTINGS, mode: "efficiency-first" },
        });
        expect(scratchpadSnapshot.contextInjectionBytes).toBeLessThanOrEqual(efficiencyBudget);

        // 2) Checklist-only
        const checklistHarness = makeAdaptiveTurnHarness({
          stateDir,
          workspaceRoot,
          fileSystem,
          path,
          threadId,
          prompt: "Inspect parser streaming behavior",
          adaptiveExecution: {
            executionMode: "augmented",
            capabilities: {
              scratchpadPolicy: "disabled",
              checklistPolicy: "enabled",
              teamPolicy: "disabled",
            },
          },
          usageSaver: { mode: "balanced" },
        });

        yield* Effect.gen(function* () {
          const service = yield* ProviderTurnStart.ProviderTurnStartServiceV2;
          yield* service.start({
            threadId: checklistHarness.threadId,
            runId: checklistHarness.runId,
          });
        }).pipe(Effect.provide(checklistHarness.layer));

        const checklistPrompt = checklistHarness.startedTurns[0]!.message.text;
        expect(checklistPrompt).toContain('<preinjected_team_state mode="augmented"');
        expect(checklistPrompt).toContain("Update parser AST handling for streaming tokens");
        expect(checklistPrompt).not.toContain("incremental parser");

        // 3) Tight custom budget enforcement on selective formatter
        const tightMaxBytes = 240;
        const formatted = ProviderTurnStart.formatSelectiveAdaptiveTeamState({
          mode: "augmented",
          activatedCapabilities: ["scratchpad", "checklist"],
          checklistItems: Array.from({ length: 12 }, (_, idx) => ({
            id: `task-${idx + 1}`,
            text: `Complete verification step ${idx + 1} with detailed audit trail`,
            status: "pending" as const,
            owner: "coder",
          })),
          scratchpadNotes: "Long verified note ".repeat(40),
          maxBytes: tightMaxBytes,
        });
        expect(formatted).toBeDefined();
        expect(utf8ByteLength(formatted!)).toBeLessThanOrEqual(tightMaxBytes);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  effectIt.effect(
    "Mode C (team): persists adaptiveDecision before loadPreinjectedRootContext and injects root context",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "ec-adaptive-c-" });
        const stateDir = path.join(tempDir, "state");
        const workspaceRoot = path.join(tempDir, "workspace");
        yield* fileSystem.makeDirectory(stateDir, { recursive: true });
        yield* fileSystem.makeDirectory(workspaceRoot, { recursive: true });
        yield* fileSystem.writeFileString(
          path.join(workspaceRoot, "AGENTS.md"),
          "# Test Repo\nAlways verify before finishing.\n",
        );

        const threadId = ThreadId.make("thread-adaptive-c");
        const harness = makeAdaptiveTurnHarness({
          stateDir,
          workspaceRoot,
          fileSystem,
          path,
          threadId,
          prompt: "Refactor server auth and web login flow with independent security review.",
          adaptiveExecution: { executionMode: "team" },
        });

        const { snapshot, scratchpad } = yield* Effect.gen(function* () {
          const service = yield* ProviderTurnStart.ProviderTurnStartServiceV2;
          const telemetry = yield* ExecutionTelemetryMonitor.ExecutionTelemetryMonitor;
          yield* service.start({ threadId: harness.threadId, runId: harness.runId });
          const snap = yield* telemetry.getSnapshot(String(threadId));
          const pad = yield* readTeamScratchpad(threadId);
          return { snapshot: snap, scratchpad: pad };
        }).pipe(Effect.provide(harness.layer));

        expect(harness.startedTurns).toHaveLength(1);
        const sentPrompt = harness.startedTurns[0]!.message.text;
        expect(sentPrompt).toContain("<preinjected_workspace_context");
        expect(sentPrompt).toContain("Always verify before finishing.");
        expect(snapshot.contextInjectionBytes).toBeGreaterThan(0);
        expect(scratchpad.adaptiveDecision?.resolvedMode).toBe("team");
        expect((scratchpad.telemetry?.contextInjectionBytes ?? 0) > 0).toBe(true);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  effectIt.effect(
    "Mode D (hybrid): escalates in-flight on Turn 2+ without restarting native thread, records CoT-safe transition, and de-escalates cleanly",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "ec-adaptive-d-" });
        const stateDir = path.join(tempDir, "state");
        const workspaceRoot = path.join(tempDir, "workspace");
        yield* fileSystem.makeDirectory(stateDir, { recursive: true });
        yield* fileSystem.makeDirectory(workspaceRoot, { recursive: true });

        const threadId = ThreadId.make("thread-adaptive-d");
        const serverConfigLayer = Layer.mock(ServerConfig.ServerConfig)({
          stateDir,
          worktreesDir: path.join(stateDir, "worktrees"),
        } as ServerConfig.ServerConfig["Service"]);

        // Persist a Turn-1 Mode A decision + blocked/dependent checklist item before Turn 2.
        yield* Effect.gen(function* () {
          const scope = yield* teamScratchpadScope(threadId);
          yield* recordAdaptiveStateToScratchpadStore(scope, {
            adaptiveDecision: {
              requestedMode: "auto",
              resolvedMode: "native",
              rationaleSummary: "Simple initial edit.",
              reasonCodes: ["simple_single_step"],
              activatedCapabilities: [],
              maxParallelAgents: 1,
              usageSaverMode: "balanced",
              signals: {
                complexityScore: 0.1,
                riskScore: 0.1,
                uncertaintyScore: 0.1,
                estimatedFileCount: 1,
                estimatedStepCount: 1,
                workspaceRootCount: 1,
                parallelizableWorkstreams: 0,
                requiresCrossSurfaceParity: false,
                requiresIndependentVerification: false,
                hasSecuritySensitiveScope: false,
                hasExistingScratchpadState: false,
                hasExistingChecklistState: false,
                promptCharCount: 20,
              },
              decidedAt: "2026-04-01T12:00:00.000Z",
            },
          });
          yield* mutateTeamChecklist(scope, {
            action: "add_item",
            id: "dep-1",
            text: "Fix migration deadlock across server and database schema",
            status: "blocked",
            blockedReason: "Needs schema lock order review",
          });
        }).pipe(Effect.provide(serverConfigLayer));

        // Turn 2 with 82% context occupancy + repeated verification failures on an existing native
        // thread -> escalates in-flight without restarting/rotating the native session.
        const turn2Harness = makeAdaptiveTurnHarness({
          stateDir,
          workspaceRoot,
          fileSystem,
          path,
          threadId,
          turnIndex: 2,
          firstPrompt: "Fix typo in README",
          prompt: "Also coordinate database migration and security audit across server and web.",
          nativeThreadId: "native-thread-preserve-1",
          contextUsage: { usedTokens: 164_000, maxTokens: 200_000 },
          adaptiveExecution: { executionMode: "auto" },
        });

        const afterTurn2 = yield* Effect.gen(function* () {
          const service = yield* ProviderTurnStart.ProviderTurnStartServiceV2;
          const telemetry = yield* ExecutionTelemetryMonitor.ExecutionTelemetryMonitor;
          yield* telemetry.recordVerification({ scopeKey: String(threadId), passed: false });
          yield* telemetry.recordVerification({ scopeKey: String(threadId), passed: false });
          yield* service.start({ threadId: turn2Harness.threadId, runId: turn2Harness.runId });
          return yield* readTeamScratchpad(threadId);
        }).pipe(Effect.provide(turn2Harness.layer));

        // Thread was resumed in-flight without restarting/rotating the native session.
        expect(turn2Harness.resumeThread).toHaveBeenCalledTimes(1);
        expect(turn2Harness.ensureThread).not.toHaveBeenCalled();

        const turn2Prompt = turn2Harness.startedTurns[0]!.message.text;
        expect(turn2Prompt).toContain(
          '<adaptive_mode_transition from="native" to="team" direction="escalate"',
        );
        expect(turn2Prompt).not.toContain("<thinking>");
        expect(afterTurn2.adaptiveDecision?.resolvedMode).toBe("team");
        expect(afterTurn2.modeTransitions?.length).toBeGreaterThanOrEqual(1);
        const escalation = afterTurn2.modeTransitions!.at(-1)!;
        expect(escalation.fromMode).toBe("native");
        expect(escalation.toMode).toBe("team");
        expect(escalation.direction).toBe("escalate");
        expect(escalation.rationaleSummary).not.toContain("<thinking>");

        // Verify hysteresis-guarded in-flight de-escalation from augmented -> native on a calm
        // Turn 3+ once overhead is no longer justified, still without restarting the thread.
        const deescThreadId = ThreadId.make("thread-adaptive-d-deesc");
        yield* Effect.gen(function* () {
          const scope = yield* teamScratchpadScope(deescThreadId);
          yield* recordAdaptiveStateToScratchpadStore(scope, {
            adaptiveDecision: {
              requestedMode: "auto",
              resolvedMode: "augmented",
              rationaleSummary: "Temporarily escalated for context pressure.",
              reasonCodes: ["pre_compaction_context_pressure"],
              activatedCapabilities: ["scratchpad", "compaction"],
              maxParallelAgents: 1,
              usageSaverMode: "balanced",
              signals: {
                complexityScore: 0.15,
                riskScore: 0.1,
                uncertaintyScore: 0.1,
                estimatedFileCount: 1,
                estimatedStepCount: 1,
                workspaceRootCount: 1,
                parallelizableWorkstreams: 0,
                requiresCrossSurfaceParity: false,
                requiresIndependentVerification: false,
                hasSecuritySensitiveScope: false,
                hasExistingScratchpadState: false,
                hasExistingChecklistState: false,
                promptCharCount: 20,
              },
              decidedAt: "2026-04-01T12:00:00.000Z",
            },
          });
        }).pipe(Effect.provide(serverConfigLayer));

        const turn3Harness = makeAdaptiveTurnHarness({
          stateDir,
          workspaceRoot,
          fileSystem,
          path,
          threadId: deescThreadId,
          turnIndex: 3,
          firstPrompt: "Fix typo in README",
          prompt: "Format comments",
          nativeThreadId: "native-thread-preserve-2",
          contextUsage: { usedTokens: 20_000, maxTokens: 200_000 },
          adaptiveExecution: { executionMode: "auto" },
        });

        const afterTurn3 = yield* Effect.gen(function* () {
          const service = yield* ProviderTurnStart.ProviderTurnStartServiceV2;
          yield* service.start({ threadId: turn3Harness.threadId, runId: turn3Harness.runId });
          return yield* readTeamScratchpad(deescThreadId);
        }).pipe(Effect.provide(turn3Harness.layer));

        expect(turn3Harness.resumeThread).toHaveBeenCalledTimes(1);
        expect(turn3Harness.ensureThread).not.toHaveBeenCalled();
        const turn3Prompt = turn3Harness.startedTurns[0]!.message.text;
        expect(turn3Prompt).toContain(
          '<adaptive_mode_transition from="augmented" to="native" direction="deescalate"',
        );
        expect(afterTurn3.adaptiveDecision?.resolvedMode).toBe("native");
        expect(afterTurn3.modeTransitions?.some((t) => t.direction === "deescalate")).toBe(true);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  effectIt.effect(
    "Slash commands bypass adaptive routing completely even when augmented/team mode is configured",
    () =>
      Effect.gen(function* () {
        expect(ProviderTurnStart.isSlashCommandPrompt("/compact")).toBe(true);
        expect(ProviderTurnStart.isSlashCommandPrompt("  /review src/index.ts")).toBe(true);
        expect(ProviderTurnStart.isSlashCommandPrompt("Refactor /api/routes")).toBe(false);

        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "ec-adaptive-slash-" });
        const stateDir = path.join(tempDir, "state");
        const workspaceRoot = path.join(tempDir, "workspace");
        yield* fileSystem.makeDirectory(stateDir, { recursive: true });
        yield* fileSystem.makeDirectory(workspaceRoot, { recursive: true });
        yield* fileSystem.writeFileString(
          path.join(workspaceRoot, "AGENTS.md"),
          "# Repo instructions\n",
        );

        const harness = makeAdaptiveTurnHarness({
          stateDir,
          workspaceRoot,
          fileSystem,
          path,
          prompt: "/custom-command --flag",
          adaptiveExecution: { executionMode: "team" },
        });

        yield* Effect.gen(function* () {
          const service = yield* ProviderTurnStart.ProviderTurnStartServiceV2;
          yield* service.start({ threadId: harness.threadId, runId: harness.runId });
        }).pipe(Effect.provide(harness.layer));

        expect(harness.startedTurns).toHaveLength(1);
        expect(harness.startedTurns[0]!.message.text).toBe("/custom-command --flag");
        expect(harness.startedTurns[0]!.message.text).not.toContain("<preinjected_");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  effectIt.effect(
    "Capability discovery uses ProviderAdapterRegistry.getValidatedCapabilities and falls back cleanly on error",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "ec-adaptive-cap-" });
        const stateDir = path.join(tempDir, "state");
        const workspaceRoot = path.join(tempDir, "workspace");
        yield* fileSystem.makeDirectory(stateDir, { recursive: true });
        yield* fileSystem.makeDirectory(workspaceRoot, { recursive: true });

        const threadId = ThreadId.make("thread-adaptive-cap");
        const getValidatedCapabilities = vi.fn(() =>
          Effect.succeed({
            capabilities: DEFAULT_TEST_CAPABILITIES,
            effectiveContextWindowTokens: 100_000,
            sources: ["runtime-metadata" as const],
            downgrades: [],
          }),
        );

        // 80k / 100k validated window = 80% occupancy -> triggers hybrid escalation even though
        // providerThread.contextUsage.maxTokens claimed 400k (20% occupancy).
        const harness = makeAdaptiveTurnHarness({
          stateDir,
          workspaceRoot,
          fileSystem,
          path,
          threadId,
          turnIndex: 2,
          firstPrompt: "Fix typo",
          prompt: "Continue investigation",
          nativeThreadId: "native-cap-1",
          contextUsage: { usedTokens: 80_000, maxTokens: 400_000 },
          adaptiveExecution: { executionMode: "auto" },
          adapterRegistryLayer: Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
            getValidatedCapabilities: getValidatedCapabilities as never,
          }),
        });

        const pad = yield* Effect.gen(function* () {
          const service = yield* ProviderTurnStart.ProviderTurnStartServiceV2;
          yield* service.start({ threadId: harness.threadId, runId: harness.runId });
          return yield* readTeamScratchpad(threadId);
        }).pipe(Effect.provide(harness.layer));

        expect(getValidatedCapabilities).toHaveBeenCalledTimes(1);
        expect(pad.adaptiveDecision?.resolvedMode).toBe("augmented");
        expect(pad.adaptiveDecision?.activatedCapabilities).toContain("compaction");

        // Graceful fallback when registry lookup fails
        const fallbackHarness = makeAdaptiveTurnHarness({
          stateDir,
          workspaceRoot,
          fileSystem,
          path,
          threadId: ThreadId.make("thread-adaptive-cap-fallback"),
          prompt: "Fix typo",
          adaptiveExecution: { executionMode: "auto" },
          adapterRegistryLayer: Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
            getValidatedCapabilities: (instanceId) =>
              Effect.fail(
                new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({ instanceId }),
              ),
          }),
        });

        yield* Effect.gen(function* () {
          const service = yield* ProviderTurnStart.ProviderTurnStartServiceV2;
          yield* service.start({
            threadId: fallbackHarness.threadId,
            runId: fallbackHarness.runId,
          });
        }).pipe(Effect.provide(fallbackHarness.layer));

        expect(fallbackHarness.startedTurns).toHaveLength(1);
        expect(fallbackHarness.startedTurns[0]!.message.text).toBe("Fix typo");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("IdleCompactionService pre-compaction checkpoint preservation", () => {
  it("buildPreCompactionCheckpointNote summarizes active checklist, verified decisions, and blockers while stripping private CoT", () => {
    const note = IdleCompactionService.buildPreCompactionCheckpointNote({
      triggerSummary:
        "Pre-compaction checkpoint <thinking>secret chain of thought</thinking> before idle compaction.",
      checklist: [
        {
          id: "c1",
          text: "Ship API endpoint <thought>internal guess</thought>",
          status: "in_progress",
          owner: "coder",
        },
        { id: "c2", text: "Old completed task", status: "completed" },
        {
          id: "c3",
          text: "Waiting on TLS cert",
          status: "blocked",
          blockedReason: "Infra approval pending",
        },
      ],
      entries: [
        {
          text: "### Auth\nUse PKCE flow <thinking>hidden rationale</thinking>",
          heading: "Auth",
          structured: true,
          metadata: { id: "e1", kind: "decision", scope: "team", verified: true, version: 1 },
        },
        {
          text: "Unverified guess should be omitted",
          heading: "Guess",
          structured: true,
          metadata: { id: "e2", kind: "decision", scope: "team", verified: false, version: 1 },
        },
        {
          text: "Stale decision should be omitted",
          heading: "Stale",
          structured: true,
          metadata: {
            id: "e3",
            kind: "decision",
            scope: "team",
            verified: true,
            stale: true,
            version: 1,
          },
        },
        {
          text: "CI flake on Windows runner",
          heading: "Blocker",
          structured: true,
          metadata: {
            id: "e4",
            kind: "unresolved_problem",
            scope: "team",
            verified: false,
            version: 1,
          },
        },
      ],
    });

    expect(note).toContain("Checklist: 1/3 completed, 1 active, 1 blocked/failed.");
    expect(note).toContain("Ship API endpoint");
    expect(note).toContain("Use PKCE flow");
    expect(note).toContain("Infra approval pending");
    expect(note).toContain("CI flake on Windows runner");
    expect(note).not.toContain("secret chain of thought");
    expect(note).not.toContain("internal guess");
    expect(note).not.toContain("hidden rationale");
    expect(note).not.toContain("Unverified guess");
    expect(note).not.toContain("Stale decision");
  });

  effectIt.effect(
    "flushes verified team checkpoint and records telemetry before idle /compact when Scratchpad/Hybrid is active, and skips file creation in pure Mode A",
    () =>
      Effect.gen(function* () {
        const NOW_MS = Date.parse("2026-04-01T12:00:00.000Z");
        yield* TestClock.setTime(NOW_MS);
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "ec-idle-ckpt-" });

        const runScenario = (mode: "hybrid" | "native") =>
          Effect.gen(function* () {
            const stateDir = path.join(tempDir, `state-${mode}`);
            yield* fileSystem.makeDirectory(stateDir, { recursive: true });
            const threadId = ThreadId.make(`thread-idle-${mode}`);
            const projectId = ProjectId.make(`project-idle-${mode}`);
            const runId = RunId.make(`run-idle-${mode}`);
            const messageId = MessageId.make(`msg-idle-${mode}`);
            const providerThreadId = ProviderThreadId.make(`pt-idle-${mode}`);
            const providerInstanceId = ProviderInstanceId.make("claudeAgent");
            const now = DateTime.makeUnsafe(NOW_MS);
            const expiresAt = DateTime.formatIso(DateTime.makeUnsafe(NOW_MS + 2 * 60_000));

            const serverConfigLayer = Layer.mock(ServerConfig.ServerConfig)({
              stateDir,
              worktreesDir: path.join(stateDir, "worktrees"),
            } as ServerConfig.ServerConfig["Service"]);

            if (mode === "hybrid") {
              yield* Effect.gen(function* () {
                const scope = yield* teamScratchpadScope(threadId);
                yield* mutateTeamChecklist(scope, {
                  action: "add_item",
                  id: "h1",
                  text: "Preserve auth state before compaction",
                  status: "in_progress",
                });
                yield* mutateTeamScratchpad(scope, {
                  action: "append",
                  heading: "Verified fact",
                  note: "Session tokens expire in 15m.",
                  kind: "verified_fact",
                  scope: "team",
                  verified: true,
                });
                yield* recordAdaptiveStateToScratchpadStore(scope, {
                  adaptiveDecision: {
                    requestedMode: "auto",
                    resolvedMode: "hybrid",
                    rationaleSummary: "Escalated due to high context occupancy.",
                    reasonCodes: ["pre_compaction_context_pressure"],
                    activatedCapabilities: ["scratchpad", "checklist", "compaction"],
                    maxParallelAgents: 1,
                    usageSaverMode: "balanced",
                    signals: {
                      complexityScore: 0.4,
                      riskScore: 0.3,
                      uncertaintyScore: 0.5,
                      estimatedFileCount: 2,
                      estimatedStepCount: 3,
                      workspaceRootCount: 1,
                      parallelizableWorkstreams: 0,
                      requiresCrossSurfaceParity: false,
                      requiresIndependentVerification: false,
                      hasSecuritySensitiveScope: false,
                      hasExistingScratchpadState: true,
                      hasExistingChecklistState: true,
                      promptCharCount: 40,
                    },
                    decidedAt: DateTime.formatIso(now),
                  },
                });
              }).pipe(Effect.provide(serverConfigLayer));
            }

            const appThread = makeAppThread({
              threadId,
              projectId,
              providerInstanceId,
              providerThreadId,
              now,
            });
            const threadShell = makeThreadShell({
              threadId,
              projectId,
              providerInstanceId,
              providerThreadId,
              now,
            });
            const completedRun: OrchestrationV2ThreadProjection["runs"][number] = {
              id: runId,
              threadId,
              ordinal: 1,
              providerInstanceId,
              providerThreadId,
              modelSelection: { instanceId: providerInstanceId, model: "claude-sonnet-4-6" },
              userMessageId: messageId,
              rootNodeId: NodeId.make(`node-idle-${mode}`),
              activeAttemptId: RunAttemptId.make(`attempt-idle-${mode}`),
              status: "completed",
              requestedAt: now,
              startedAt: now,
              completedAt: now,
              checkpointId: null,
              contextHandoffId: null,
            };
            const data: OrchestrationV2ThreadProjection = {
              thread: appThread,
              runs: [completedRun],
              messages: [
                {
                  id: messageId,
                  threadId,
                  runId,
                  nodeId: null,
                  role: "user",
                  text: "Implement feature",
                  attachments: [],
                  streaming: false,
                  createdBy: "user",
                  creationSource: "web",
                  createdAt: now,
                  updatedAt: now,
                },
              ],
              providerThreads: [
                {
                  id: providerThreadId,
                  driver: ProviderDriverKind.make("claudeAgent"),
                  providerInstanceId,
                  providerSessionId: null,
                  appThreadId: threadId,
                  ownerNodeId: null,
                  nativeThreadRef: {
                    driver: ProviderDriverKind.make("claudeAgent"),
                    nativeId: `claude-native-${mode}`,
                    strength: "strong",
                  },
                  nativeConversationHeadRef: null,
                  status: "idle",
                  firstRunOrdinal: 1,
                  lastRunOrdinal: 1,
                  handoffIds: [],
                  forkedFrom: null,
                  createdAt: now,
                  updatedAt: now,
                },
              ],
              providerTurns: [
                {
                  id: ProviderTurnId.make(`turn-idle-${mode}`),
                  providerThreadId,
                  nodeId: NodeId.make(`node-idle-${mode}`),
                  runAttemptId: RunAttemptId.make(`attempt-idle-${mode}`),
                  ordinal: 1,
                  nativeTurnRef: null,
                  status: "completed",
                  tokenUsage: {
                    usedTokens: 210_000,
                    maxTokens: 250_000,
                    promptCacheExpiresAt: expiresAt,
                    updatedAt: DateTime.formatIso(now),
                  },
                  startedAt: now,
                  completedAt: now,
                },
              ],
              runtimeRequests: [],
              turnItems: [],
              contextTransfers: [],
              attempts: [],
              nodes: [],
              subagents: [],
              providerSessions: [],
              plans: [],
              checkpointScopes: [],
              checkpoints: [],
              contextHandoffs: [],
              visibleTurnItems: [],
              updatedAt: now,
            };

            const dispatchedTexts: Array<string> = [];
            let checkpointExistedAtDispatch = false;
            const done = yield* Deferred.make<void>();
            const tracer = Tracer.make({
              span(options) {
                const span = new Tracer.NativeSpan(options);
                const end = span.end.bind(span);
                span.end = (...args) => {
                  end(...args);
                  if (span.name === "IdleCompactionService.compactWhenDue") {
                    Deferred.doneUnsafe(done, Effect.void);
                  }
                };
                return span;
              },
            });

            const threadManagementLayer = Layer.mock(
              ThreadManagementService.ThreadManagementService,
            )({
              getThreadShell: () => Effect.succeed(threadShell),
            });
            const scratchpadReadLayer = Layer.mergeAll(
              serverConfigLayer,
              threadManagementLayer,
              Layer.succeed(FileSystem.FileSystem, fileSystem),
              Layer.succeed(Path.Path, path),
            );
            const deps = Layer.mergeAll(
              serverConfigLayer,
              ExecutionTelemetryMonitor.ExecutionTelemetryMonitorLive,
              threadManagementLayer,
              Layer.mock(Orchestrator.OrchestratorV2)({
                streamDomainEvents: Stream.make({
                  id: EventId.make(`idle-ev-${mode}`),
                  type: "run.updated",
                  threadId,
                  runId,
                  occurredAt: now,
                  payload: completedRun,
                } as OrchestrationV2DomainEvent),
                dispatch: (cmd) =>
                  Effect.gen(function* () {
                    if (cmd.type === "message.dispatch") {
                      dispatchedTexts.push(cmd.text);
                      if (mode === "hybrid") {
                        const pad = yield* readTeamScratchpad(threadId);
                        checkpointExistedAtDispatch = pad.entries.some(
                          (entry) =>
                            entry.metadata?.kind === "checkpoint" &&
                            entry.metadata.verified === true &&
                            entry.metadata.scope === "team",
                        );
                      }
                    }
                    return { sequence: 1, storedEvents: [] };
                  }).pipe(Effect.provide(scratchpadReadLayer), Effect.orDie),
              }),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getThread: () => Effect.succeed(data.thread),
                getThreadRecords: () => Effect.succeed(data),
              }),
              ServerSettings.layerTest({
                ...DEFAULT_SERVER_SETTINGS,
                idleCompaction: "beforeCacheExpires",
                adaptiveExecution: {
                  ...DEFAULT_ADAPTIVE_EXECUTION_SETTINGS,
                  executionMode: mode === "hybrid" ? "hybrid" : "native",
                },
              }),
            );

            return yield* Effect.gen(function* () {
              const service = yield* IdleCompactionService.make;
              yield* service.start();
              yield* Deferred.await(done);
              const telemetry = yield* ExecutionTelemetryMonitor.ExecutionTelemetryMonitor;
              const snap = yield* telemetry.getSnapshot(String(threadId));
              const scratchpadExists = yield* fileSystem.exists(path.join(stateDir, "scratchpads"));
              const pad = scratchpadExists ? yield* readTeamScratchpad(threadId) : undefined;
              return {
                dispatchedTexts,
                checkpointExistedAtDispatch,
                snap,
                scratchpadExists,
                pad,
              };
            }).pipe(Effect.provide(deps), Effect.withTracer(tracer));
          });

        const hybridResult = yield* runScenario("hybrid");
        expect(hybridResult.dispatchedTexts).toEqual([IDLE_COMPACTION_TEXT]);
        expect(hybridResult.checkpointExistedAtDispatch).toBe(true);
        expect(hybridResult.snap.recoveryCount).toBe(1);
        const checkpointEntry = hybridResult.pad!.entries.find(
          (e) => e.metadata?.kind === "checkpoint" && e.metadata.verified === true,
        );
        expect(checkpointEntry).toBeDefined();
        expect(checkpointEntry!.text).toContain("Preserve auth state before compaction");
        expect(checkpointEntry!.text).toContain("Session tokens expire in 15m.");

        const nativeResult = yield* runScenario("native");
        expect(nativeResult.dispatchedTexts).toEqual([IDLE_COMPACTION_TEXT]);
        expect(nativeResult.scratchpadExists).toBe(false);
        expect(nativeResult.snap.recoveryCount).toBe(1);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("ContextHandoffService pre-handoff recovery checkpoint preservation", () => {
  effectIt.effect(
    "persists verified recovery checkpoints and records telemetry on cross-provider and fork handoffs when Scratchpad/Hybrid is active, and skips file creation in Mode A",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "ec-handoff-ckpt-" });
        const stateDir = path.join(tempDir, "state");
        yield* fileSystem.makeDirectory(stateDir, { recursive: true });

        const now = DateTime.makeUnsafe("2026-04-01T12:00:00.000Z");
        const hybridThreadId = ThreadId.make("thread-handoff-hybrid");
        const nativeThreadId = ThreadId.make("thread-handoff-native");
        const projectId = ProjectId.make("project-handoff");
        const fromProvider = ProviderInstanceId.make("claudeAgent");
        const toProvider = ProviderInstanceId.make("codex");
        const fromProviderThreadId = ProviderThreadId.make("pt-from");
        const toProviderThreadId = ProviderThreadId.make("pt-to");

        const serverConfigLayer = Layer.mock(ServerConfig.ServerConfig)({
          stateDir,
          worktreesDir: path.join(stateDir, "worktrees"),
        } as ServerConfig.ServerConfig["Service"]);

        // Seed hybrid thread state in teamScratchpadStore.
        yield* Effect.gen(function* () {
          const scope = yield* teamScratchpadScope(hybridThreadId);
          yield* mutateTeamChecklist(scope, {
            action: "add_item",
            id: "x1",
            text: "Migrate handoff state across providers",
            status: "in_progress",
          });
          yield* mutateTeamScratchpad(scope, {
            action: "append",
            heading: "Constraint",
            note: "Preserve verified schema contract.",
            kind: "constraint",
            scope: "team",
            verified: true,
          });
          yield* recordAdaptiveStateToScratchpadStore(scope, {
            adaptiveDecision: {
              requestedMode: "auto",
              resolvedMode: "hybrid",
              rationaleSummary: "Hybrid active prior to provider handoff.",
              reasonCodes: ["hybrid_uncertain_or_borderline_scope"],
              activatedCapabilities: ["scratchpad", "checklist"],
              maxParallelAgents: 1,
              usageSaverMode: "balanced",
              signals: {
                complexityScore: 0.45,
                riskScore: 0.4,
                uncertaintyScore: 0.55,
                estimatedFileCount: 3,
                estimatedStepCount: 3,
                workspaceRootCount: 1,
                parallelizableWorkstreams: 0,
                requiresCrossSurfaceParity: false,
                requiresIndependentVerification: false,
                hasSecuritySensitiveScope: false,
                hasExistingScratchpadState: true,
                hasExistingChecklistState: true,
                promptCharCount: 40,
              },
              decidedAt: DateTime.formatIso(now),
            },
          });
        }).pipe(Effect.provide(serverConfigLayer));

        const sampleItems: ReadonlyArray<OrchestrationV2TurnItem> = [
          {
            id: TurnItemId.make("item-1"),
            threadId: hybridThreadId,
            runId: RunId.make("run-1"),
            nodeId: null,
            providerThreadId: fromProviderThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "completed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "user_message",
            messageId: MessageId.make("msg-1"),
            text: "Start migration",
            createdBy: "user",
            creationSource: "web",
            inputIntent: "turn_start",
            attachments: [],
          },
        ];

        const testLayer = ContextHandoffService.layer.pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              IdAllocator.layer,
              serverConfigLayer,
              ExecutionTelemetryMonitor.ExecutionTelemetryMonitorLive,
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadShell: (tid) =>
                  Effect.succeed(
                    makeThreadShell({
                      threadId: tid,
                      projectId,
                      providerInstanceId: fromProvider,
                      providerThreadId: fromProviderThreadId,
                      now,
                    }),
                  ),
              }),
            ),
          ),
        );

        const result = yield* Effect.gen(function* () {
          const handoffService = yield* ContextHandoffService.ContextHandoffServiceV2;
          const telemetry = yield* ExecutionTelemetryMonitor.ExecutionTelemetryMonitor;

          // 1) Cross-provider handoff on hybrid thread -> flushes verified recovery checkpoint
          yield* handoffService.prepareProviderHandoff({
            threadId: hybridThreadId,
            targetRunId: RunId.make("run-2"),
            transferId: ContextTransferId.make("transfer-provider-1"),
            fromProviderThreadIds: [fromProviderThreadId],
            toProviderThreadId,
            fromProviderInstanceId: fromProvider,
            toProviderInstanceId: toProvider,
            coveredRunOrdinals: { from: 1, to: 1 },
            strategy: "delta_since_target_last_seen",
            runs: [],
            items: sampleItems,
            createdAt: now,
          });

          // 2) Fork delta handoff on hybrid thread -> flushes second recovery checkpoint
          yield* handoffService.prepareForkDelta({
            sourceThreadId: hybridThreadId,
            targetThreadId: ThreadId.make("thread-fork-child"),
            targetRunId: RunId.make("run-fork-1"),
            transferId: ContextTransferId.make("transfer-fork-1"),
            fromProviderThreadIds: [fromProviderThreadId],
            toProviderThreadId,
            fromProviderInstanceId: fromProvider,
            toProviderInstanceId: toProvider,
            coveredRunOrdinals: { from: 1, to: 1 },
            deltaItems: sampleItems,
            createdAt: now,
          });

          // 3) Cross-provider handoff on pure Mode A thread -> no scratchpad files created
          yield* handoffService.prepareProviderHandoff({
            threadId: nativeThreadId,
            targetRunId: RunId.make("run-native-2"),
            transferId: ContextTransferId.make("transfer-native-1"),
            fromProviderThreadIds: [fromProviderThreadId],
            toProviderThreadId,
            fromProviderInstanceId: fromProvider,
            toProviderInstanceId: toProvider,
            coveredRunOrdinals: { from: 1, to: 1 },
            strategy: "delta_since_target_last_seen",
            runs: [],
            items: sampleItems,
            createdAt: now,
          });

          const hybridSnap = yield* telemetry.getSnapshot(String(hybridThreadId));
          const hybridPad = yield* readTeamScratchpad(hybridThreadId);
          const nativeScope = yield* teamScratchpadScope(nativeThreadId);
          const nativeScratchpadFileExists = yield* fileSystem.exists(nativeScope.scratchpadPath);
          return { hybridSnap, hybridPad, nativeScratchpadFileExists };
        }).pipe(Effect.provide(testLayer));

        expect(result.hybridSnap.recoveryCount).toBe(2);
        const checkpoints = result.hybridPad.entries.filter(
          (entry) =>
            entry.metadata?.kind === "checkpoint" &&
            entry.metadata.verified === true &&
            entry.metadata.scope === "team",
        );
        expect(checkpoints.length).toBe(2);
        expect(checkpoints[0]!.text).toContain("Migrate handoff state across providers");
        expect(checkpoints[0]!.text).toContain("Preserve verified schema contract.");
        expect(result.nativeScratchpadFileExists).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  effectIt.effect(
    "single-agent teamSlot:null forces native adaptiveInstructions on Turn 1 and transitions cleanly across follow-up turns",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "ec-adaptive-slot-" });
        const stateDir = path.join(tempDir, "state");
        const workspaceRoot = path.join(tempDir, "workspace");
        yield* fileSystem.makeDirectory(stateDir, { recursive: true });
        yield* fileSystem.makeDirectory(workspaceRoot, { recursive: true });

        // 1) Turn 1 with teamSlot: null forces native mode even with complex team-like prompt
        const turn1ThreadId = ThreadId.make("thread-adaptive-slot-turn1");
        const turn1Harness = makeAdaptiveTurnHarness({
          stateDir,
          workspaceRoot,
          fileSystem,
          path,
          threadId: turn1ThreadId,
          prompt:
            "Refactor server auth and web login flow across multiple modules with security review.",
          adaptiveExecution: { executionMode: "auto" },
          hasLaunchAssignments: true,
          teamSlot: null,
        });
        yield* Effect.gen(function* () {
          const service = yield* ProviderTurnStart.ProviderTurnStartServiceV2;
          yield* service.start({ threadId: turn1Harness.threadId, runId: turn1Harness.runId });
        }).pipe(Effect.provide(turn1Harness.layer));

        expect(turn1Harness.startedTurns).toHaveLength(1);
        expect(turn1Harness.startedTurns[0]!.adaptiveInstructions).toEqual({
          resolvedExecutionMode: "native",
          activatedCapabilities: [],
        });
        expect(turn1Harness.startedTurns[0]!.message.text).not.toContain("<preinjected_team_state");

        // 2) Follow-up turn switching from single-agent (native) -> team slot ("team1")
        const switchToTeamHarness = makeAdaptiveTurnHarness({
          stateDir,
          workspaceRoot,
          fileSystem,
          path,
          threadId: turn1ThreadId,
          turnIndex: 2,
          firstPrompt: "Fix typo in README",
          prompt: "Now coordinate a multi-module refactor with security review.",
          nativeThreadId: "native-slot-switch",
          adaptiveExecution: { executionMode: "auto" },
          teamSlot: "team1",
        });
        yield* Effect.gen(function* () {
          const service = yield* ProviderTurnStart.ProviderTurnStartServiceV2;
          yield* service.start({
            threadId: switchToTeamHarness.threadId,
            runId: switchToTeamHarness.runId,
          });
        }).pipe(Effect.provide(switchToTeamHarness.layer));

        expect(switchToTeamHarness.startedTurns).toHaveLength(1);
        expect(
          switchToTeamHarness.startedTurns[0]!.adaptiveInstructions?.resolvedExecutionMode,
        ).toBe("team");

        // 3) Follow-up turn switching from team -> single-agent (teamSlot: null)
        const switchToNativeHarness = makeAdaptiveTurnHarness({
          stateDir,
          workspaceRoot,
          fileSystem,
          path,
          threadId: turn1ThreadId,
          turnIndex: 3,
          firstPrompt: "Coordinate a multi-module refactor",
          prompt: "Just explain this helper directly.",
          nativeThreadId: "native-slot-switch",
          adaptiveExecution: { executionMode: "auto" },
          teamSlot: null,
        });
        const persistedAfterNativeSwitch = yield* Effect.gen(function* () {
          const service = yield* ProviderTurnStart.ProviderTurnStartServiceV2;
          yield* service.start({
            threadId: switchToNativeHarness.threadId,
            runId: switchToNativeHarness.runId,
          });
          return yield* readTeamScratchpad(turn1ThreadId);
        }).pipe(Effect.provide(switchToNativeHarness.layer));

        expect(switchToNativeHarness.startedTurns).toHaveLength(1);
        expect(switchToNativeHarness.startedTurns[0]!.adaptiveInstructions).toEqual({
          resolvedExecutionMode: "native",
          activatedCapabilities: [],
        });
        expect(switchToNativeHarness.startedTurns[0]!.message.text).not.toContain(
          "<preinjected_team_state",
        );
        expect(persistedAfterNativeSwitch.adaptiveDecision?.resolvedMode).toBe("native");

        // 4) Follow-up turn with executionMode: "native" + teamSlot: "team1" stays native
        const forcedNativeWithSlotHarness = makeAdaptiveTurnHarness({
          stateDir,
          workspaceRoot,
          fileSystem,
          path,
          threadId: turn1ThreadId,
          turnIndex: 3,
          firstPrompt: "Coordinate a multi-module refactor",
          prompt: "Coordinate a multi-module refactor with security review.",
          nativeThreadId: "native-slot-switch",
          adaptiveExecution: { executionMode: "native" },
          teamSlot: "team1",
        });
        yield* Effect.gen(function* () {
          const service = yield* ProviderTurnStart.ProviderTurnStartServiceV2;
          yield* service.start({
            threadId: forcedNativeWithSlotHarness.threadId,
            runId: forcedNativeWithSlotHarness.runId,
          });
        }).pipe(Effect.provide(forcedNativeWithSlotHarness.layer));

        expect(forcedNativeWithSlotHarness.startedTurns).toHaveLength(1);
        expect(forcedNativeWithSlotHarness.startedTurns[0]!.adaptiveInstructions).toEqual({
          resolvedExecutionMode: "native",
          activatedCapabilities: [],
        });
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
