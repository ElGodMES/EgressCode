// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ServerSettings,
  ThreadId,
  type ModelSelection,
  type OrchestrationV2ProviderTurn,
} from "@egresscode/contracts";
import * as IdAllocator from "@egresscode/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@egresscode/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@egresscode/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@egresscode/provider-core/server/ProviderHost";
import {
  ecAcpPromptWithInstructions,
  type EcAcpInstructionState,
} from "@egresscode/provider-core/server/orchestrationInstructions";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";
import { describe, expect, it } from "vite-plus/test";

import {
  AcpProviderCapabilitiesV2,
  acpInstructionStateForTurn,
  acpTurnPayloadTokenUsage,
  clearDeliveredCompactionMarker,
  makeAcpAdapterV2,
  recordDeliveredInstructionState,
  recordDeliveredRuntimeInstructions,
} from "./adapter.ts";
import {
  acpSessionMcpServers,
  make as makeAcpSessionRuntime,
  summarizeAcpInvalidParams,
  type AcpSessionRuntime,
  type AcpSessionRuntimeEvent,
  type AcpSessionRuntimeStartResult,
} from "./AcpSessionRuntime.ts";
import {
  createAcpTurnTokenUsageAccumulator,
  getAcpAccumulatedUsage,
  recordAcpPromptUsage,
  recordAcpUsageUpdate,
} from "./AcpTurnTokenUsage.ts";
import type { AcpSessionModeState } from "./runtimeModel.ts";

describe("summarizeAcpInvalidParams", () => {
  it("keeps actionable union issues and drops unrelated schema branches", () => {
    const message = [
      "Invalid params",
      '├─ Expected { readonly action: "read"; readonly path: string }',
      '│  └─ ["path"]',
      "│     └─ Expected string, got 42",
      '└─ Expected { readonly action: "clear" }',
      '   └─ ["action"]',
      '      └─ Expected "clear", got "read"',
    ].join("\n");
    expect(summarizeAcpInvalidParams(message)).toBe("path: Expected string, got 42");
  });

  it("keeps a discriminant mismatch when it is the only issue", () => {
    expect(
      summarizeAcpInvalidParams('Invalid params\n└─ ["mode"]\n   └─ Expected "wait", got 42'),
    ).toBe('mode: Expected "wait", got 42');
  });

  it("preserves concise messages and caps verbose provider messages", () => {
    expect(summarizeAcpInvalidParams("Invalid params: unknown model")).toBe(
      "Invalid params: unknown model",
    );
    expect(summarizeAcpInvalidParams("x".repeat(1000) + "\ncheck model\nextra")).toBe(
      "x".repeat(239) + "…\ncheck model",
    );
  });
});

describe("acpSessionMcpServers", () => {
  const stdioEccode = {
    name: "eccode",
    command: "node",
    args: ["acp-mcp-bridge"],
    env: [],
  };
  const stdioMarketplace = {
    type: "stdio" as const,
    name: "github-mcp",
    command: "npx",
    args: ["-y", "github-mcp"],
    env: [],
  };
  const httpEccode = {
    type: "http" as const,
    name: "eccode",
    url: "http://127.0.0.1:43123/mcp",
    headers: [{ name: "Authorization", value: "Bearer token" }],
  };

  it("selects HTTP MCP when mcpCapabilities.http is true and falls back to stdio otherwise", () => {
    expect(
      acpSessionMcpServers({
        initializeResult: {
          protocolVersion: 1,
          agentCapabilities: { mcpCapabilities: { http: true } },
        },
        mcpServers: [stdioEccode],
        httpMcpServers: [httpEccode],
      }),
    ).toEqual([httpEccode]);

    expect(
      acpSessionMcpServers({
        initializeResult: {
          protocolVersion: 1,
          agentCapabilities: { mcpCapabilities: { http: false } },
        },
        mcpServers: [stdioEccode],
        httpMcpServers: [httpEccode],
      }),
    ).toEqual([stdioEccode]);
  });

  it("preserves marketplace stdio servers alongside HTTP eccode only when stdio is supported for the negotiated protocol version", () => {
    expect(
      acpSessionMcpServers({
        initializeResult: {
          protocolVersion: 1,
          agentCapabilities: { mcpCapabilities: { http: true } },
        },
        mcpServers: [stdioEccode, stdioMarketplace],
        httpMcpServers: [httpEccode],
      }),
    ).toEqual([httpEccode, stdioMarketplace]);

    expect(
      acpSessionMcpServers({
        initializeResult: {
          protocolVersion: 2,
          agentCapabilities: { mcpCapabilities: { http: true } },
        },
        mcpServers: [stdioEccode, stdioMarketplace],
        httpMcpServers: [httpEccode],
      }),
    ).toEqual([httpEccode]);

    expect(
      acpSessionMcpServers({
        initializeResult: {
          protocolVersion: 2,
          agentCapabilities: { mcpCapabilities: { http: true, stdio: true } },
        },
        mcpServers: [stdioEccode, stdioMarketplace],
        httpMcpServers: [httpEccode],
      }),
    ).toEqual([httpEccode, stdioMarketplace]);
  });
});

describe("ACP turn token usage and prompt instruction delivery", () => {
  const usage = (inputTokens: number, outputTokens: number) => ({
    totalTokens: inputTokens + outputTokens,
    inputTokens,
    outputTokens,
  });

  it("exposes cumulative mid-turn spend on running turns and settles it at the terminal", () => {
    // usage_update counters are cumulative per prompt, so each running tick grows.
    expect(acpTurnPayloadTokenUsage(usage(100, 20), false, "running")).toEqual({
      usageScope: "main_agent",
      usageStatus: "partial",
      hasSubagents: false,
      inputTokens: 100,
      outputTokens: 20,
    });
    expect(acpTurnPayloadTokenUsage(usage(250, 60), true, "running")).toEqual({
      usageScope: "main_agent",
      usageStatus: "partial",
      hasSubagents: true,
      inputTokens: 250,
      outputTokens: 60,
    });
    // A running turn with no usage yet reports nothing rather than "unavailable".
    expect(acpTurnPayloadTokenUsage(undefined, false, "running")).toBeUndefined();
    expect(acpTurnPayloadTokenUsage(undefined, false, "pending")).toBeUndefined();
    expect(acpTurnPayloadTokenUsage(usage(300, 75), false, "completed")).toMatchObject({
      usageStatus: "complete",
      inputTokens: 300,
      outputTokens: 75,
    });
    expect(acpTurnPayloadTokenUsage(undefined, false, "failed")).toEqual({
      usageScope: "main_agent",
      usageStatus: "unavailable",
      hasSubagents: false,
    });
  });

  it("records delivered instructions once so the next prompt does not re-inject them", () => {
    const state: EcAcpInstructionState = {
      interactionMode: "default",
      hasEcMcp: true,
      hasDeviceTools: false,
      rosterResolved: false,
    };
    const first = ecAcpPromptWithInstructions({ prompt: "Start work.", state });
    expect(first).toContain("<ec_code_instructions>");

    const marker = Symbol("compaction");
    const delivery = {
      sessionId: "session-1",
      instructionState: state,
      runtimeInstructions: "runtime notes",
      compactionMarker: marker,
    };
    const states = recordDeliveredInstructionState(new Map(), delivery);
    expect(states.get("session-1")).toEqual(state);
    expect(recordDeliveredRuntimeInstructions(new Map(), delivery).get("session-1")).toBe(
      "runtime notes",
    );
    const continuation = ecAcpPromptWithInstructions({
      prompt: "Continue.",
      state,
      previousState: states.get("session-1")!,
    });
    expect(continuation).not.toContain("<ec_code_instructions>");

    // Only the marker this prompt observed is cleared; a newer compaction survives.
    expect(clearDeliveredCompactionMarker(new Map([["session-1", marker]]), delivery).size).toBe(0);
    const newer = Symbol("newer-compaction");
    expect(
      clearDeliveredCompactionMarker(new Map([["session-1", newer]]), delivery).get("session-1"),
    ).toBe(newer);

    // A prompt that carried no instruction block leaves recorded state untouched.
    const noBlock = { ...delivery, instructionState: undefined, runtimeInstructions: undefined };
    expect(recordDeliveredInstructionState(states, noBlock)).toBe(states);
    expect(
      clearDeliveredCompactionMarker(new Map([["session-1", marker]]), noBlock).get("session-1"),
    ).toBe(marker);
  });

  it("trims instructions for delegated subagent turns and keeps full instructions top-level", () => {
    const base = {
      interactionMode: "default",
      hasEcMcp: true,
      hasDeviceTools: true,
      rosterResolved: false,
    } as const;
    const topLevelPrompt = "Fix the login bug.";
    const topLevel = acpInstructionStateForTurn({ base, messageText: topLevelPrompt });
    expect(topLevel.delegatedRole).toBeUndefined();
    const full = ecAcpPromptWithInstructions({ prompt: topLevelPrompt, state: topLevel });
    for (const prose of [
      "## Egress Code browser",
      "computer_screenshot",
      "device_open",
      "ec_thread_launch",
      "Orchestrator leading an agent team",
    ]) {
      expect(full).toContain(prose);
    }

    const roles = [
      [
        "Act as the implementation sub-agent for this task.\n\nTeam Coder. Fix it.",
        "implementation",
      ],
      ["Act as the review sub-agent for this task.\nReview it.", "review"],
      ["[[egresscode:leaf-inspector:v1]]\nFind MAX_WALK_ENTRIES", "inspector"],
      ["Ultrathink:\n[[egresscode:planner:v1]]\nPlan it.", "planner"],
    ] as const;
    for (const [prompt, role] of roles) {
      const state = acpInstructionStateForTurn({ base, messageText: prompt });
      expect(state.delegatedRole).toBe(role);
      const trimmed = ecAcpPromptWithInstructions({ prompt, state });
      expect(trimmed).toContain("<ec_code_instructions>");
      for (const prose of [
        "## Egress Code browser",
        "computer_screenshot",
        "device_open",
        "ec_thread_launch",
        "Orchestrator leading an agent team",
      ]) {
        expect(trimmed).not.toContain(prose);
      }
      expect(Buffer.byteLength(trimmed) - Buffer.byteLength(prompt)).toBeLessThan(
        Buffer.byteLength(full) - Buffer.byteLength(topLevelPrompt),
      );

      // Follow-up turns carry no marker; the session keeps its role so nothing is re-injected.
      const followUp = acpInstructionStateForTurn({
        base,
        messageText: "Also update the test.",
        previousState: state,
      });
      expect(followUp).toEqual(state);
      expect(
        ecAcpPromptWithInstructions({
          prompt: "Also update the test.",
          state: followUp,
          previousState: state,
        }),
      ).toBe("Also update the test.");
    }

    // Only leading markers count: role words later in the prose never trim instructions.
    for (const prose of [
      "Fix what Reviewer reported.\nAct as the review sub-agent for this task.",
      "Implement Planner's plan. [[egresscode:leaf-inspector:v1]]",
      "Team Coder handed this over; finish it.",
    ]) {
      expect(
        acpInstructionStateForTurn({ base, messageText: prose }).delegatedRole,
      ).toBeUndefined();
    }
  });

  it("detects delegatedRole when Turn 1 prepends inline context with inlineContextLength", () => {
    const base = {
      interactionMode: "default",
      hasEcMcp: true,
      hasDeviceTools: true,
      rosterResolved: false,
    } as const;
    const inlinePrefix =
      'Workspace context for the target root is pre-injected below.\n\n<preinjected_workspace_context root="/wt">\n### AGENTS.md\n# Rules\n</preinjected_workspace_context>\n\nUser message:\n';
    const userMessage =
      "Act as the implementation sub-agent for this task.\n\nTeam Coder. Fix the bug.";
    const fullText = `${inlinePrefix}${userMessage}`;

    const state = acpInstructionStateForTurn({
      base,
      messageText: fullText,
      inlineContextLength: inlinePrefix.length,
    });
    expect(state.delegatedRole).toBe("implementation");

    const trimmed = ecAcpPromptWithInstructions({ prompt: fullText, state });
    expect(trimmed).toContain("<ec_code_instructions>");
    for (const prose of [
      "## Egress Code browser",
      "computer_screenshot",
      "device_open",
      "ec_thread_launch",
      "Orchestrator leading an agent team",
    ]) {
      expect(trimmed).not.toContain(prose);
    }
  });
});

const ACP_TEST_DRIVER = ProviderDriverKind.make("acpRegistry");
const decodeServerSettings = Schema.decodeSync(ServerSettings);
const testSelfInvocation = {
  command: process.execPath,
  entrypoint: undefined,
} as const;

const testProviderHostLayer = Layer.succeed(ProviderHost.ProviderHost, {
  paths: {
    cwd: process.cwd(),
    baseDir: process.cwd(),
    stateDir: process.cwd(),
    providerStatusCacheDir: process.cwd(),
    attachmentsDir: process.cwd(),
  },
  settings: {
    get: Effect.succeed(decodeServerSettings({})),
    withSnapshot: (use) => use(decodeServerSettings({})),
    changes: Stream.empty,
    subscribe: Effect.succeed(Stream.empty),
  },
  shouldRunBackgroundWork: () => Effect.succeed(false),
  resolveAttachmentPath: () => null,
  credentials: () =>
    Effect.succeed({
      binding: { owner: "ec", key: "test" },
      get: Effect.succeedNone,
      set: () => Effect.void,
      remove: Effect.void,
    }),
});

const adapterTestLayer = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  IdAllocator.layer,
  McpProviderSessions.layer,
  testProviderHostLayer,
);

type RecordedRpcCall =
  | { readonly method: "session/new"; readonly sessionId: string }
  | { readonly method: "session/load"; readonly sessionId: string }
  | { readonly method: "session/set_model"; readonly modelId: string }
  | {
      readonly method: "session/set_config_option";
      readonly configId: string;
      readonly value: string | boolean;
    }
  | { readonly method: "session/set_mode"; readonly modeId: string }
  | { readonly method: "session/prompt"; readonly sessionId: string };

interface StubAcpRuntimeConfig {
  readonly sessionId?: string;
  readonly initialModels?: EffectAcpSchema.SessionModelState | null;
  readonly initialModes?: AcpSessionModeState;
  readonly initialConfigOptions?: ReadonlyArray<EffectAcpSchema.SessionConfigOption>;
  readonly onSetSessionModel?: (
    modelId: string,
    helpers: {
      readonly setConfigOptions: (
        next: ReadonlyArray<EffectAcpSchema.SessionConfigOption>,
      ) => Effect.Effect<void>;
    },
  ) => Effect.Effect<EffectAcpSchema.SetSessionModelResponse, EffectAcpErrors.AcpError>;
  readonly onSetConfigOption?: (
    configId: string,
    value: string | boolean,
  ) => Effect.Effect<EffectAcpSchema.SetSessionConfigOptionResponse, EffectAcpErrors.AcpError>;
  readonly onPrompt?: (
    ordinal: number,
    emitSessionUpdate: (
      notification: EffectAcpSchema.SessionNotification,
    ) => Effect.Effect<void, EffectAcpErrors.AcpError>,
  ) => Effect.Effect<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>;
}

const makeStubAcpRuntime = (config: StubAcpRuntimeConfig) => {
  const sessionId = config.sessionId ?? "stub-session-1";
  const calls: Array<RecordedRpcCall> = [];
  let promptOrdinal = 0;

  const makeRuntime = () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<AcpSessionRuntimeEvent>();
      const configOptionsRef = yield* SubscriptionRef.make<
        ReadonlyArray<EffectAcpSchema.SessionConfigOption>
      >(config.initialConfigOptions ?? []);
      const modeStateRef = yield* Ref.make<AcpSessionModeState | undefined>(config.initialModes);
      const sessionUpdateHandlerRef = yield* Ref.make<
        | ((
            notification: EffectAcpSchema.SessionNotification,
          ) => Effect.Effect<void, EffectAcpErrors.AcpError>)
        | undefined
      >(undefined);

      const emitSessionUpdate = (notification: EffectAcpSchema.SessionNotification) =>
        Ref.get(sessionUpdateHandlerRef).pipe(
          Effect.flatMap((handler) => (handler ? handler(notification) : Effect.void)),
        );

      const makeStartResult = (id: string): AcpSessionRuntimeStartResult => ({
        sessionId: id,
        initializeResult: {
          protocolVersion: 1,
          agentCapabilities: { loadSession: true },
          authMethods: [],
        },
        sessionSetupResult: {
          sessionId: id,
          ...(config.initialModels === undefined ? {} : { models: config.initialModels }),
          ...(config.initialModes === undefined ? {} : { modes: config.initialModes }),
          ...(config.initialConfigOptions === undefined
            ? {}
            : { configOptions: [...config.initialConfigOptions] }),
        },
        modelConfigId: undefined,
      });

      const runtime: AcpSessionRuntime["Service"] = {
        handleRequestPermission: () => Effect.void,
        handleElicitation: () => Effect.void,
        handleMcpConnect: () => Effect.void,
        handleMcpMessage: () => Effect.void,
        handleMcpDisconnect: () => Effect.void,
        handleMcpNotification: () => Effect.void,
        handleReadTextFile: () => Effect.void,
        handleWriteTextFile: () => Effect.void,
        handleCreateTerminal: () => Effect.void,
        handleTerminalOutput: () => Effect.void,
        handleTerminalWaitForExit: () => Effect.void,
        handleTerminalKill: () => Effect.void,
        handleTerminalRelease: () => Effect.void,
        handleSessionUpdate: (handler) => Ref.set(sessionUpdateHandlerRef, handler),
        handleElicitationComplete: () => Effect.void,
        handleUnknownExtRequest: () => Effect.void,
        handleUnknownExtNotification: () => Effect.void,
        handleExtRequest: () => Effect.void,
        handleExtNotification: () => Effect.void,
        initialize: () =>
          Effect.succeed({
            protocolVersion: 1,
            agentCapabilities: { loadSession: true },
            authMethods: [],
          }),
        start: () =>
          Effect.sync(() => {
            calls.push({ method: "session/new", sessionId });
            return makeStartResult(sessionId);
          }),
        getEvents: () => Stream.fromQueue(events),
        drainEvents: Effect.void,
        getModeState: Ref.get(modeStateRef),
        getConfigOptions: SubscriptionRef.get(configOptionsRef),
        configOptionChanges: SubscriptionRef.changes(configOptionsRef),
        loadSession: (loadedSessionId) =>
          Effect.gen(function* () {
            calls.push({ method: "session/load", sessionId: loadedSessionId });
            yield* SubscriptionRef.set(configOptionsRef, config.initialConfigOptions ?? []);
            yield* Ref.set(modeStateRef, config.initialModes);
            return makeStartResult(loadedSessionId);
          }),
        resumeSession: (resumedSessionId) => Effect.succeed(makeStartResult(resumedSessionId)),
        forkSession: (forkedSessionId) => Effect.succeed(makeStartResult(forkedSessionId)),
        listSessions: () => Effect.succeed({ sessions: [] }),
        closeSession: () => Effect.succeed({}),
        deleteSession: () => Effect.succeed({}),
        listProviders: Effect.succeed({ providers: [] }),
        setProvider: () => Effect.succeed({}),
        disableProvider: () => Effect.succeed({}),
        logout: Effect.succeed({}),
        prompt: (_payload, promptOptions) =>
          Effect.gen(function* () {
            promptOrdinal += 1;
            calls.push({ method: "session/prompt", sessionId });
            if (promptOptions?.dispatched !== undefined) {
              yield* Deferred.succeed(promptOptions.dispatched, undefined);
            }
            if (config.onPrompt !== undefined) {
              return yield* config.onPrompt(promptOrdinal, emitSessionUpdate);
            }
            return { stopReason: "end_turn" as const };
          }),
        cancel: Effect.void,
        setMode: (modeId) =>
          Effect.gen(function* () {
            calls.push({ method: "session/set_mode", modeId });
            yield* Ref.update(modeStateRef, (current) =>
              current === undefined ? current : { ...current, currentModeId: modeId },
            );
            return {};
          }),
        setSessionModel: (modelId) =>
          Effect.gen(function* () {
            calls.push({ method: "session/set_model", modelId });
            if (config.onSetSessionModel !== undefined) {
              return yield* config.onSetSessionModel(modelId, {
                setConfigOptions: (next) => SubscriptionRef.set(configOptionsRef, next),
              });
            }
            return {};
          }),
        setConfigOption: (configId, value) =>
          Effect.gen(function* () {
            calls.push({ method: "session/set_config_option", configId, value });
            if (config.onSetConfigOption !== undefined) {
              const response = yield* config.onSetConfigOption(configId, value);
              if (response.configOptions !== undefined) {
                yield* SubscriptionRef.set(configOptionsRef, response.configOptions);
              }
              return response;
            }
            const updated = (yield* SubscriptionRef.get(configOptionsRef)).map((option) =>
              option.id === configId ? { ...option, currentValue: value } : option,
            ) as ReadonlyArray<EffectAcpSchema.SessionConfigOption>;
            yield* SubscriptionRef.set(configOptionsRef, updated);
            return { configOptions: [...updated] };
          }),
        setModel: () => Effect.void,
        request: () => Effect.succeed({}),
        notify: () => Effect.void,
      };
      return runtime;
    });

  return { calls, makeRuntime };
};

const makeAdapterTurnInput = (input: {
  readonly threadId: ThreadId;
  readonly providerThread: Parameters<
    ProviderAdapter.ProviderAdapterV2SessionRuntime["startTurn"]
  >[0]["providerThread"];
  readonly modelSelection: ModelSelection;
  readonly runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy;
  readonly now: DateTime.Utc;
  readonly ordinal: number;
}): ProviderAdapter.ProviderAdapterV2TurnInput => {
  const runId = RunId.make(`run-${input.threadId}-${input.ordinal}`);
  const rootNodeId = NodeId.make(`node-${input.threadId}-${input.ordinal}`);
  const attemptId = RunAttemptId.make(`attempt-${input.threadId}-${input.ordinal}`);
  const messageId = MessageId.make(`msg-${input.threadId}-${input.ordinal}`);
  return {
    appThread: {
      createdBy: "user",
      creationSource: "web",
      id: input.threadId,
      projectId: ProjectId.make("project-acp-test"),
      title: "ACP Test Thread",
      providerInstanceId: input.modelSelection.instanceId,
      modelSelection: input.modelSelection,
      runtimeMode: input.runtimePolicy.runtimeMode,
      interactionMode: input.runtimePolicy.interactionMode,
      branch: null,
      worktreePath: null,
      activeProviderThreadId: input.providerThread.id,
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: input.threadId,
      },
      forkedFrom: null,
      createdAt: input.now,
      updatedAt: input.now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
    threadId: input.threadId,
    runId,
    runOrdinal: input.ordinal,
    providerTurnOrdinal: input.ordinal,
    rootNodeId,
    attemptId,
    providerThread: input.providerThread,
    modelSelection: input.modelSelection,
    runtimePolicy: input.runtimePolicy,
    message: {
      messageId,
      text: `Prompt ${input.ordinal}`,
      attachments: [],
      createdBy: "user",
      creationSource: "web",
    },
  };
};

describe("ACP model, non-mode configOptions, and cumulative turn token usage", () => {
  effectIt.effect(
    "forwards explicit model, thought_level, and mode before session/prompt when session/new omits configOptions and models",
    () =>
      Effect.gen(function* () {
        const stub = makeStubAcpRuntime({
          initialModes: {
            currentModeId: "accept-edits",
            availableModes: [
              { id: "accept-edits", name: "Code" },
              { id: "smart", name: "Smart" },
            ],
          },
        });
        const instanceId = ProviderInstanceId.make("acpRegistry_devin");
        const threadId = ThreadId.make("thread-devin-model-and-options");
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          selfInvocation: testSelfInvocation,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            makeRuntime: stub.makeRuntime,
          },
        });
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection: ModelSelection = {
          instanceId,
          model: "claude-fable-5-2-medium",
          options: [
            { id: "mode", value: "smart" },
            { id: "thought_level", value: "high" },
          ],
        };
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-devin-1"),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        yield* session.startTurn(
          makeAdapterTurnInput({
            threadId,
            providerThread,
            modelSelection,
            runtimePolicy,
            now,
            ordinal: 1,
          }),
        );
        yield* session.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runDrain,
        );

        const promptIndex = stub.calls.findIndex((call) => call.method === "session/prompt");
        expect(promptIndex).toBeGreaterThan(0);
        const beforePrompt = stub.calls.slice(0, promptIndex);
        expect(beforePrompt).toContainEqual({
          method: "session/set_model",
          modelId: "claude-fable-5-2-medium",
        });
        expect(beforePrompt).toContainEqual({
          method: "session/set_config_option",
          configId: "thought_level",
          value: "high",
        });
        expect(beforePrompt).toContainEqual({
          method: "session/set_mode",
          modeId: "smart",
        });
      }).pipe(Effect.scoped, Effect.provide(adapterTestLayer)),
  );

  effectIt.effect(
    "reads live configOptions after setSessionModel, matches thought_level by unique category, and applies selections on session/load",
    () =>
      Effect.gen(function* () {
        const stub = makeStubAcpRuntime({
          sessionId: "devin-session-initial",
          initialModels: {
            currentModelId: "adaptive",
            availableModels: [
              { modelId: "adaptive", name: "Adaptive" },
              { modelId: "claude-fable-5-2-medium", name: "Claude Fable 5.2" },
            ],
          },
          initialModes: {
            currentModeId: "accept-edits",
            availableModes: [
              { id: "accept-edits", name: "Code" },
              { id: "smart", name: "Smart" },
            ],
          },
          onSetSessionModel: (modelId, helpers) =>
            Effect.gen(function* () {
              if (modelId === "claude-fable-5-2-medium") {
                yield* helpers.setConfigOptions([
                  {
                    id: "thinking_level",
                    name: "Thinking",
                    category: "thought_level",
                    type: "select",
                    currentValue: "medium",
                    options: [
                      { value: "low", name: "Low" },
                      { value: "medium", name: "Medium" },
                      { value: "high", name: "High" },
                    ],
                  },
                ]);
              }
              return {};
            }),
        });
        const instanceId = ProviderInstanceId.make("acpRegistry_devin_cat");
        const threadId = ThreadId.make("thread-devin-cat-load");
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          selfInvocation: testSelfInvocation,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            makeRuntime: stub.makeRuntime,
          },
        });
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection: ModelSelection = {
          instanceId,
          model: "claude-fable-5-2-medium",
          options: [
            { id: "mode", value: "smart" },
            { id: "thought_level", value: "high" },
          ],
        };
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-devin-cat"),
          modelSelection,
          runtimePolicy,
        });

        const startupModelIdx = stub.calls.findIndex((call) => call.method === "session/set_model");
        const startupConfigIdx = stub.calls.findIndex(
          (call) =>
            call.method === "session/set_config_option" &&
            call.configId === "thinking_level" &&
            call.value === "high",
        );
        expect(startupModelIdx).toBeGreaterThanOrEqual(0);
        expect(startupConfigIdx).toBeGreaterThan(startupModelIdx);

        const initialThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        stub.calls.length = 0;
        const now = yield* DateTime.now;
        const loadedThread = yield* session.resumeThread({
          providerThread: {
            ...initialThread,
            id: ProviderThreadId.make("provider-thread-loaded"),
            nativeThreadRef: {
              driver: ACP_TEST_DRIVER,
              nativeId: "devin-session-loaded",
              strength: "strong",
            },
            updatedAt: now,
          },
          modelSelection,
          runtimePolicy,
        });
        yield* session.startTurn(
          makeAdapterTurnInput({
            threadId,
            providerThread: loadedThread,
            modelSelection,
            runtimePolicy,
            now,
            ordinal: 1,
          }),
        );
        yield* session.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runDrain,
        );
        const loadIdx = stub.calls.findIndex(
          (call) => call.method === "session/load" && call.sessionId === "devin-session-loaded",
        );
        const loadModelIdx = stub.calls.findIndex(
          (call) =>
            call.method === "session/set_model" && call.modelId === "claude-fable-5-2-medium",
        );
        const loadConfigIdx = stub.calls.findIndex(
          (call) =>
            call.method === "session/set_config_option" &&
            call.configId === "thinking_level" &&
            call.value === "high",
        );
        const loadPromptIdx = stub.calls.findIndex((call) => call.method === "session/prompt");
        expect(loadIdx).toBeGreaterThanOrEqual(0);
        expect(loadModelIdx).toBeGreaterThan(loadIdx);
        expect(loadConfigIdx).toBeGreaterThan(loadModelIdx);
        expect(loadPromptIdx).toBeGreaterThan(loadConfigIdx);
      }).pipe(Effect.scoped, Effect.provide(adapterTestLayer)),
  );

  effectIt.effect(
    "fails with AcpModelSelectionError when session/set_model rejects or does not support explicit model instead of silently running default",
    () =>
      Effect.gen(function* () {
        const stub = makeStubAcpRuntime({
          onSetSessionModel: () =>
            Effect.fail(
              new EffectAcpErrors.AcpRequestError({
                code: -32601,
                errorMessage: "Method not found: session/set_model",
              }),
            ),
        });
        const instanceId = ProviderInstanceId.make("acpRegistry_devin_reject");
        const threadId = ThreadId.make("thread-devin-reject");
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          selfInvocation: testSelfInvocation,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            makeRuntime: stub.makeRuntime,
          },
        });
        const exit = yield* Effect.exit(
          adapter.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("provider-session-devin-reject"),
            modelSelection: { instanceId, model: "claude-fable-5-2-medium" },
            runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: process.cwd(),
            }),
          }),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        expect(stub.calls).toContainEqual({
          method: "session/set_model",
          modelId: "claude-fable-5-2-medium",
        });
        if (Exit.isFailure(exit)) {
          expect(String(exit.cause)).toContain(
            'The agent did not accept the model "claude-fable-5-2-medium"',
          );
        }
      }).pipe(Effect.scoped, Effect.provide(adapterTestLayer)),
  );

  effectIt.effect(
    "validates availableModels when non-empty and honors alwaysSetModel when currentModelId matches",
    () =>
      Effect.gen(function* () {
        const stub = makeStubAcpRuntime({
          initialModels: {
            currentModelId: "claude-fable-5-2-medium",
            availableModels: [{ modelId: "claude-fable-5-2-medium", name: "Claude Fable 5.2" }],
          },
        });
        const instanceId = ProviderInstanceId.make("acpRegistry_always_set");
        const threadId = ThreadId.make("thread-always-set");
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          selfInvocation: testSelfInvocation,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            alwaysSetModel: true,
            makeRuntime: stub.makeRuntime,
          },
        });
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-always-set"),
          modelSelection: { instanceId, model: "claude-fable-5-2-medium" },
          runtimePolicy,
        });
        expect(stub.calls).toContainEqual({
          method: "session/set_model",
          modelId: "claude-fable-5-2-medium",
        });

        stub.calls.length = 0;
        const badExit = yield* Effect.exit(
          adapter.openSession({
            threadId: ThreadId.make("thread-always-set-bad"),
            providerSessionId: ProviderSessionId.make("provider-session-always-set-bad"),
            modelSelection: { instanceId, model: "nonexistent-model" },
            runtimePolicy,
          }),
        );
        expect(Exit.isFailure(badExit)).toBe(true);
        expect(stub.calls.some((call) => call.method === "session/set_model")).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(adapterTestLayer)),
  );

  effectIt.effect(
    "accumulates multi-step ACP usage_update tokens across steps, deduplicates repeats, reconciles prompt usage, preserves latest context usedTokens, and resets per turn",
    () =>
      Effect.gen(function* () {
        const sessionId = "devin-multistep-session";
        const stub = makeStubAcpRuntime({
          sessionId,
          onPrompt: (ordinal, emitSessionUpdate) =>
            Effect.gen(function* () {
              if (ordinal === 1) {
                // Step 1 (keyed) + duplicate repeat of Step 1
                yield* emitSessionUpdate({
                  sessionId,
                  update: {
                    sessionUpdate: "usage_update",
                    used: 1_280,
                    size: 200_000,
                    _meta: {
                      "cognition.ai/stepId": "step-1",
                      "cognition.ai/inputTokens": 1_200,
                      "cognition.ai/cachedReadTokens": 900,
                      "cognition.ai/outputTokens": 80,
                      "cognition.ai/thoughtTokens": 20,
                    },
                  },
                });
                yield* emitSessionUpdate({
                  sessionId,
                  update: {
                    sessionUpdate: "usage_update",
                    used: 1_280,
                    size: 200_000,
                    _meta: {
                      "cognition.ai/stepId": "step-1",
                      "cognition.ai/inputTokens": 1_200,
                      "cognition.ai/cachedReadTokens": 900,
                      "cognition.ai/outputTokens": 80,
                      "cognition.ai/thoughtTokens": 20,
                    },
                  },
                });
                // Step 2 (unkeyed) + exact duplicate unkeyed snapshot
                yield* emitSessionUpdate({
                  sessionId,
                  update: {
                    sessionUpdate: "usage_update",
                    used: 2_710,
                    size: 200_000,
                    _meta: {
                      "cognition.ai/inputTokens": 2_500,
                      "cognition.ai/cachedReadTokens": 1_800,
                      "cognition.ai/outputTokens": 210,
                      "cognition.ai/thoughtTokens": 45,
                    },
                  },
                });
                yield* emitSessionUpdate({
                  sessionId,
                  update: {
                    sessionUpdate: "usage_update",
                    used: 2_710,
                    size: 200_000,
                    _meta: {
                      "cognition.ai/inputTokens": 2_500,
                      "cognition.ai/cachedReadTokens": 1_800,
                      "cognition.ai/outputTokens": 210,
                      "cognition.ai/thoughtTokens": 45,
                    },
                  },
                });
                // Step 3 (unkeyed)
                yield* emitSessionUpdate({
                  sessionId,
                  update: {
                    sessionUpdate: "usage_update",
                    used: 4_350,
                    size: 200_000,
                    _meta: {
                      "cognition.ai/inputTokens": 4_000,
                      "cognition.ai/cachedReadTokens": 3_100,
                      "cognition.ai/outputTokens": 350,
                      "cognition.ai/thoughtTokens": 75,
                    },
                  },
                });
                // Single-step prompt usage must NOT overwrite 3-step cumulative totals.
                return {
                  stopReason: "end_turn" as const,
                  usage: {
                    inputTokens: 4_000,
                    cachedReadTokens: 3_100,
                    outputTokens: 350,
                    thoughtTokens: 75,
                    totalTokens: 4_350,
                  },
                };
              }
              if (ordinal === 2) {
                yield* emitSessionUpdate({
                  sessionId,
                  update: {
                    sessionUpdate: "usage_update",
                    used: 5_100,
                    size: 200_000,
                    _meta: {
                      "cognition.ai/inputTokens": 4_900,
                      "cognition.ai/cachedReadTokens": 4_100,
                      "cognition.ai/outputTokens": 200,
                    },
                  },
                });
                return { stopReason: "end_turn" as const };
              }
              return {
                stopReason: "end_turn" as const,
                usage: {
                  inputTokens: 300,
                  outputTokens: 50,
                  totalTokens: 350,
                },
              };
            }),
        });
        const instanceId = ProviderInstanceId.make("acpRegistry_devin_usage");
        const threadId = ThreadId.make("thread-devin-multistep-usage");
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          selfInvocation: testSelfInvocation,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            reportsPerTurnPromptUsage: true,
            makeRuntime: stub.makeRuntime,
          },
        });
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection: ModelSelection = { instanceId, model: "default" };
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-devin-usage"),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const eventsQueue = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* session.events.pipe(
          Stream.runForEach((event) => Queue.offer(eventsQueue, event)),
          Effect.forkScoped,
        );
        const takeUntilTerminal = Effect.gen(function* () {
          const collected: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
          while (true) {
            const next = yield* Queue.take(eventsQueue);
            collected.push(next);
            if (next.type === "turn.terminal") return collected;
          }
        });
        const now = yield* DateTime.now;
        const runTurn = (ordinal: number) =>
          Effect.gen(function* () {
            yield* session.startTurn(
              makeAdapterTurnInput({
                threadId,
                providerThread,
                modelSelection,
                runtimePolicy,
                now,
                ordinal,
              }),
            );
            const events = yield* takeUntilTerminal;
            const completedTurn = events.findLast(
              (
                event,
              ): event is Extract<
                ProviderAdapter.ProviderAdapterV2Event,
                { readonly type: "provider_turn.updated" }
              > =>
                event.type === "provider_turn.updated" && event.providerTurn.status === "completed",
            )?.providerTurn as OrchestrationV2ProviderTurn | undefined;
            const latestThread = events.findLast(
              (
                event,
              ): event is Extract<
                ProviderAdapter.ProviderAdapterV2Event,
                { readonly type: "provider_thread.updated" }
              > => event.type === "provider_thread.updated",
            )?.providerThread;
            return { completedTurn, latestThread };
          });

        const turn1 = yield* runTurn(1);
        expect(turn1.completedTurn?.turnTokenUsage).toEqual({
          usageScope: "main_agent",
          usageStatus: "complete",
          hasSubagents: false,
          inputTokens: 7_700,
          cachedInputTokens: 5_800,
          outputTokens: 640,
          reasoningTokens: 140,
        });
        expect(turn1.completedTurn?.tokenUsage).toMatchObject({
          usedTokens: 4_350,
          maxTokens: 200_000,
          inputTokens: 7_700,
          cachedInputTokens: 5_800,
          outputTokens: 640,
          reasoningOutputTokens: 140,
        });
        expect(turn1.latestThread?.contextUsage).toMatchObject({
          usedTokens: 4_350,
          maxTokens: 200_000,
        });

        const turn2 = yield* runTurn(2);
        expect(turn2.completedTurn?.turnTokenUsage).toEqual({
          usageScope: "main_agent",
          usageStatus: "complete",
          hasSubagents: false,
          inputTokens: 4_900,
          cachedInputTokens: 4_100,
          outputTokens: 200,
        });
        expect(turn2.completedTurn?.tokenUsage).toMatchObject({
          usedTokens: 5_100,
          maxTokens: 200_000,
          inputTokens: 4_900,
          cachedInputTokens: 4_100,
          outputTokens: 200,
        });
        expect(turn2.latestThread?.contextUsage).toMatchObject({
          usedTokens: 5_100,
          maxTokens: 200_000,
        });

        const turn3 = yield* runTurn(3);
        expect(turn3.completedTurn?.turnTokenUsage).toEqual({
          usageScope: "main_agent",
          usageStatus: "complete",
          hasSubagents: false,
          inputTokens: 300,
          outputTokens: 50,
        });
        expect(turn3.latestThread?.contextUsage).toMatchObject({
          usedTokens: 5_100,
          maxTokens: 200_000,
        });
      }).pipe(Effect.scoped, Effect.provide(adapterTestLayer)),
  );

  effectIt.effect(
    "re-applies model and configOptions on per-turn selection changes and skips unsupported live configOptions without sending invalid RPCs",
    () =>
      Effect.gen(function* () {
        const stub = makeStubAcpRuntime({
          sessionId: "devin-per-turn",
          initialModels: {
            currentModelId: "adaptive",
            availableModels: [
              { modelId: "adaptive", name: "Adaptive" },
              { modelId: "claude-fable-5-2-medium", name: "Claude Fable 5.2" },
              { modelId: "gpt-5-4-high", name: "GPT-5.4 High" },
            ],
          },
          initialConfigOptions: [
            {
              id: "thought_level",
              name: "Thinking",
              category: "thought_level",
              type: "select",
              currentValue: "medium",
              options: [
                { value: "low", name: "Low" },
                { value: "medium", name: "Medium" },
                { value: "high", name: "High" },
              ],
            },
          ],
        });
        const instanceId = ProviderInstanceId.make("acpRegistry_devin_per_turn");
        const threadId = ThreadId.make("thread-devin-per-turn");
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          selfInvocation: testSelfInvocation,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            makeRuntime: stub.makeRuntime,
          },
        });
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const initialSelection: ModelSelection = {
          instanceId,
          model: "claude-fable-5-2-medium",
          options: [{ id: "thought_level", value: "medium" }],
        };
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-devin-per-turn"),
          modelSelection: initialSelection,
          runtimePolicy,
        });
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection: initialSelection,
          runtimePolicy,
        });

        stub.calls.length = 0;
        const now = yield* DateTime.now;
        const updatedSelection: ModelSelection = {
          instanceId,
          model: "gpt-5-4-high",
          options: [
            { id: "thought_level", value: "high" },
            { id: "unknown_option", value: "foo" },
          ],
        };
        yield* session.startTurn(
          makeAdapterTurnInput({
            threadId,
            providerThread,
            modelSelection: updatedSelection,
            runtimePolicy,
            now,
            ordinal: 1,
          }),
        );
        yield* session.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runDrain,
        );

        const promptIdx = stub.calls.findIndex((call) => call.method === "session/prompt");
        const beforePrompt = stub.calls.slice(0, promptIdx);
        expect(beforePrompt).toContainEqual({
          method: "session/set_model",
          modelId: "gpt-5-4-high",
        });
        expect(beforePrompt).toContainEqual({
          method: "session/set_config_option",
          configId: "thought_level",
          value: "high",
        });
        expect(
          beforePrompt.some(
            (call) =>
              call.method === "session/set_config_option" && call.configId === "unknown_option",
          ),
        ).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(adapterTestLayer)),
  );

  effectIt.live(
    "AcpSessionRuntime.make setSessionModel sends session/set_model, refreshes live configOptions from config_option_update, and updates models.currentModelId",
    () =>
      Effect.gen(function* () {
        const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "acp-set-model-"));
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => NodeFS.rmSync(tempDir, { recursive: true, force: true })),
        );
        const requestLogPath = NodePath.join(tempDir, "requests.ndjson");
        const agentScriptPath = NodePath.join(tempDir, "devin-like-agent.mjs");
        NodeFS.writeFileSync(
          agentScriptPath,
          [
            'import * as fs from "node:fs";',
            'import * as readline from "node:readline";',
            `const logPath = ${JSON.stringify(requestLogPath)};`,
            'const write = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");',
            "const rl = readline.createInterface({ input: process.stdin });",
            'rl.on("line", (line) => {',
            "  if (!line.trim()) return;",
            "  const msg = JSON.parse(line);",
            '  fs.appendFileSync(logPath, JSON.stringify({ method: msg.method, params: msg.params }) + "\\n");',
            '  if (msg.method === "initialize") {',
            '    write({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });',
            "    return;",
            "  }",
            '  if (msg.method === "session/new") {',
            "    write({",
            '      jsonrpc: "2.0",',
            "      id: msg.id,",
            "      result: {",
            '        sessionId: "devin-live-1",',
            "        models: {",
            '          currentModelId: "adaptive",',
            "          availableModels: [",
            '            { modelId: "adaptive", name: "Adaptive" },',
            '            { modelId: "claude-fable-5-2-medium", name: "Claude Fable 5.2" },',
            "          ],",
            "        },",
            "        modes: {",
            '          currentModeId: "accept-edits",',
            "          availableModes: [",
            '            { id: "accept-edits", name: "Code" },',
            '            { id: "smart", name: "Smart" },',
            "          ],",
            "        },",
            "      },",
            "    });",
            "    return;",
            "  }",
            '  if (msg.method === "session/set_model") {',
            "    write({",
            '      jsonrpc: "2.0",',
            '      method: "session/update",',
            "      params: {",
            "        sessionId: msg.params.sessionId,",
            "        update: {",
            '          sessionUpdate: "config_option_update",',
            "          configOptions: [",
            "            {",
            '              id: "thought_level",',
            '              name: "Thinking",',
            '              category: "thought_level",',
            '              type: "select",',
            '              currentValue: "medium",',
            "              options: [",
            '                { value: "medium", name: "Medium" },',
            '                { value: "high", name: "High" },',
            "              ],",
            "            },",
            "          ],",
            "        },",
            "      },",
            "    });",
            '    write({ jsonrpc: "2.0", id: msg.id, result: {} });',
            "    return;",
            "  }",
            '  if (msg.method === "session/set_config_option") {',
            "    write({",
            '      jsonrpc: "2.0",',
            "      id: msg.id,",
            "      result: {",
            "        configOptions: [",
            "          {",
            '            id: "thought_level",',
            '            name: "Thinking",',
            '            category: "thought_level",',
            '            type: "select",',
            "            currentValue: msg.params.value,",
            "            options: [",
            '              { value: "medium", name: "Medium" },',
            '              { value: "high", name: "High" },',
            "            ],",
            "          },",
            "        ],",
            "      },",
            "    });",
            "    return;",
            "  }",
            '  if (msg.method === "session/set_mode") {',
            '    write({ jsonrpc: "2.0", id: msg.id, result: {} });',
            "    return;",
            "  }",
            '  if (msg.method === "session/prompt") {',
            '    write({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });',
            "  }",
            "});",
          ].join("\n"),
          "utf8",
        );

        const runtime = yield* makeAcpSessionRuntime({
          spawn: { command: process.execPath, args: [agentScriptPath] },
          cwd: process.cwd(),
          clientInfo: { name: "ec-test", version: "0.0.0" },
        });
        yield* runtime.getEvents().pipe(
          Stream.runForEach((event) =>
            event._tag === "EventStreamBarrier"
              ? Deferred.succeed(event.acknowledge, undefined)
              : Effect.void,
          ),
          Effect.forkChild,
        );
        const started = yield* runtime.start();
        expect(started.sessionSetupResult.models?.currentModelId).toBe("adaptive");
        expect(yield* runtime.getConfigOptions).toEqual([]);

        yield* runtime.setSessionModel("claude-fable-5-2-medium");
        yield* runtime.drainEvents;
        const afterModel = yield* runtime.start();
        expect(afterModel.sessionSetupResult.models?.currentModelId).toBe(
          "claude-fable-5-2-medium",
        );
        const liveOptions = yield* runtime.getConfigOptions;
        expect(liveOptions.map((option) => option.id)).toEqual(["thought_level"]);

        yield* runtime.setConfigOption("thought_level", "high");
        yield* runtime.setMode("smart");
        yield* runtime.prompt({ prompt: [{ type: "text", text: "hi" }] });

        const receivedMethods = NodeFS.readFileSync(requestLogPath, "utf8")
          .split(/\r?\n/)
          .filter((line) => line.length > 0)
          .map((line) => (JSON.parse(line) as { readonly method?: string }).method)
          .filter(
            (method): method is string =>
              method !== undefined &&
              [
                "session/new",
                "session/set_model",
                "session/set_config_option",
                "session/set_mode",
                "session/prompt",
              ].includes(method),
          );
        expect(receivedMethods).toEqual([
          "session/new",
          "session/set_model",
          "session/set_config_option",
          "session/set_mode",
          "session/prompt",
        ]);
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});

describe("AcpTurnTokenUsage", () => {
  it("replaces streaming partial updates for the same stepId, handles cumulative turn totals, normalizes Gemini once, and raises counters from prompt usage", () => {
    const acc = createAcpTurnTokenUsageAccumulator();
    const updatedAt = "2026-11-23T00:00:00.000Z";
    recordAcpUsageUpdate(acc, {
      usage: { inputTokens: 1_000, outputTokens: 20, totalTokens: 1_020 },
      used: 1_020,
      size: 100_000,
      _meta: { stepId: "step-1" },
      updatedAt,
    });
    // Final update for the same stepId replaces step-1 instead of double-counting it.
    recordAcpUsageUpdate(acc, {
      usage: { inputTokens: 1_000, outputTokens: 80, totalTokens: 1_080 },
      used: 1_080,
      size: 100_000,
      _meta: { stepId: "step-1" },
      updatedAt,
    });
    // Distinct stepId adds to cumulative spend while keeping step context occupancy at step-2.
    const afterStep2 = recordAcpUsageUpdate(acc, {
      usage: { inputTokens: 1_500, outputTokens: 120, totalTokens: 1_620 },
      used: 1_620,
      size: 100_000,
      _meta: { stepId: "step-2" },
      updatedAt,
    });
    expect(afterStep2.turnTokenUsage).toEqual({
      usedTokens: 1_620,
      maxTokens: 100_000,
      inputTokens: 2_500,
      outputTokens: 200,
      updatedAt,
    });
    expect(afterStep2.stepTokenUsage).toEqual({
      usedTokens: 1_620,
      maxTokens: 100_000,
      inputTokens: 1_500,
      outputTokens: 120,
      updatedAt,
    });

    // Explicit cumulative turn total takes per-counter max without adding on top of previous steps.
    const afterCumulative = recordAcpUsageUpdate(acc, {
      usage: { inputTokens: 3_000, outputTokens: 250, totalTokens: 3_250 },
      used: 1_800,
      size: 100_000,
      _meta: { cumulative: true },
      updatedAt,
    });
    expect(afterCumulative.turnTokenUsage).toEqual({
      usedTokens: 1_800,
      maxTokens: 100_000,
      inputTokens: 3_000,
      outputTokens: 250,
      updatedAt,
    });

    // Prompt usage with larger counters raises cumulative totals without clobbering larger existing counters.
    const afterPrompt = recordAcpPromptUsage(acc, {
      inputTokens: 3_200,
      outputTokens: 240,
      thoughtTokens: 50,
      totalTokens: 3_490,
    });
    expect(afterPrompt).toEqual({
      inputTokens: 3_200,
      outputTokens: 250,
      thoughtTokens: 50,
      totalTokens: 3_450,
    });

    // Gemini prompt normalization adds cachedReadTokens to inputTokens and thoughtTokens to outputTokens once per step.
    const geminiAcc = createAcpTurnTokenUsageAccumulator();
    recordAcpUsageUpdate(geminiAcc, {
      usage: {
        inputTokens: 200,
        cachedReadTokens: 800,
        outputTokens: 50,
        thoughtTokens: 30,
        totalTokens: 1_080,
      },
      used: 1_080,
      size: 200_000,
      _meta: { requestId: "req-1" },
      updatedAt,
      geminiUsage: true,
    });
    recordAcpUsageUpdate(geminiAcc, {
      usage: {
        inputTokens: 300,
        cachedReadTokens: 900,
        outputTokens: 60,
        thoughtTokens: 40,
        totalTokens: 1_300,
      },
      used: 1_300,
      size: 200_000,
      _meta: { requestId: "req-2" },
      updatedAt,
      geminiUsage: true,
    });
    expect(getAcpAccumulatedUsage(geminiAcc)).toEqual({
      inputTokens: 2_200,
      cachedReadTokens: 1_700,
      outputTokens: 180,
      thoughtTokens: 70,
      totalTokens: 2_380,
    });
  });
});
