import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@egresscode/contracts";
import * as IdAllocator from "@egresscode/provider-core/server/IdAllocator";
import * as MarketplaceMcp from "@egresscode/provider-core/server/MarketplaceMcp";
import * as McpProviderSessions from "@egresscode/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@egresscode/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@egresscode/provider-core/server/ProviderHost";
import { AgentScope } from "@egresscode/shared/AgentScope";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";

import {
  AcpProviderCapabilitiesV2,
  makeAcpAdapterV2,
  type AcpAdapterV2RuntimeInput,
} from "./adapter.ts";
import type * as AcpSessionRuntime from "./AcpSessionRuntime.ts";

const HOST_PATH = process.env.PATH;

describe("AcpAdapterV2 marketplace MCP context", () => {
  it.effect(
    "merges process.env with clientTerminals.environment and options.environment when reading marketplace MCP servers",
    () => {
      const seenInputs: MarketplaceMcp.MarketplaceMcpReadInput[] = [];
      const seenRuntimeInputs: AcpAdapterV2RuntimeInput[] = [];
      return Effect.gen(function* () {
        const noopHandler = () => Effect.void;
        const mockRuntime = {
          handleRequestPermission: noopHandler,
          handleElicitation: noopHandler,
          handleMcpConnect: noopHandler,
          handleMcpMessage: noopHandler,
          handleMcpDisconnect: noopHandler,
          handleMcpNotification: noopHandler,
          handleReadTextFile: noopHandler,
          handleWriteTextFile: noopHandler,
          handleCreateTerminal: noopHandler,
          handleTerminalOutput: noopHandler,
          handleTerminalWaitForExit: noopHandler,
          handleTerminalKill: noopHandler,
          handleTerminalRelease: noopHandler,
          handleSessionUpdate: noopHandler,
          handleElicitationComplete: noopHandler,
          handleUnknownExtRequest: noopHandler,
          handleUnknownExtNotification: noopHandler,
          handleExtRequest: noopHandler,
          handleExtNotification: noopHandler,
          initialize: () => Effect.succeed({ protocolVersion: 1 }),
          start: () =>
            Effect.succeed({
              sessionId: "acp-session-1",
              initializeResult: { protocolVersion: 1 },
              sessionSetupResult: {
                sessionId: "acp-session-1",
                modes: null,
                models: null,
                configOptions: [],
              },
              modelConfigId: undefined,
            }),
          getEvents: () => Stream.empty,
          drainEvents: Effect.void,
          getModeState: Effect.undefined,
          getConfigOptions: Effect.succeed([]),
          configOptionChanges: Stream.empty,
          prompt: () => Effect.succeed({ stopReason: "end_turn" }),
          cancel: Effect.void,
          closeSession: () => Effect.succeed({}),
        } as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"];

        const instanceId = ProviderInstanceId.make("acp-marketplace-env");
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          selfInvocation: {
            command: process.execPath,
            entrypoint: undefined,
          },
          clientTerminals: {
            environment: {
              GITHUB_PERSONAL_ACCESS_TOKEN: "ghp_from_terminal_env",
              EC_ACP_TERMINAL_ONLY: "terminal-value",
            },
          },
          environment: {
            GITHUB_PERSONAL_ACCESS_TOKEN: "ghp_from_adapter_env",
            DATABASE_URL: "postgres://adapter:pw@localhost/db",
          },
          flavor: {
            driver: ProviderDriverKind.make("acpRegistry"),
            capabilities: AcpProviderCapabilitiesV2,
            makeRuntime: (runtimeInput) => {
              seenRuntimeInputs.push(runtimeInput);
              return Effect.succeed(mockRuntime);
            },
          },
        });

        const threadId = ThreadId.make("thread-acp-marketplace-env");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: "/workspace/repo",
        });
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("session-acp-marketplace-env"),
          modelSelection: { instanceId, model: "default", options: [] },
          runtimePolicy,
        });
        yield* session.ensureThread({
          threadId,
          modelSelection: { instanceId, model: "default", options: [] },
          runtimePolicy,
        });

        assert.isAbove(seenInputs.length, 0);
        const captured = seenInputs.find((input) => input.cwd === "/workspace/repo");
        assert.isDefined(captured);
        assert.equal(captured?.env.GITHUB_PERSONAL_ACCESS_TOKEN, "ghp_from_adapter_env");
        assert.equal(captured?.env.DATABASE_URL, "postgres://adapter:pw@localhost/db");
        assert.equal(captured?.env.EC_ACP_TERMINAL_ONLY, "terminal-value");
        if (HOST_PATH !== undefined) {
          assert.equal(captured?.env.PATH, HOST_PATH);
        }

        assert.equal(seenRuntimeInputs.length, 1);
        assert.deepEqual(seenRuntimeInputs[0]?.mcpServers, [
          {
            type: "stdio",
            name: "postgres",
            command: "npx",
            args: ["-y", "@bytebase/dbhub", "--transport", "stdio", "--readonly"],
            env: [{ name: "DATABASE_URL", value: "postgres://adapter:pw@localhost/db" }],
          },
        ]);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            IdAllocator.layer,
            McpProviderSessions.layer,
            Layer.succeed(AgentScope, { currentThreadId: () => Effect.undefined } as never),
            Layer.succeed(ProviderHost.ProviderHost, {
              paths: { cwd: "/workspace/repo" },
              resolveAttachmentPath: () => null,
            } as unknown as ProviderHost.ProviderHost["Service"]),
            Layer.succeed(MarketplaceMcp.MarketplaceMcp, {
              servers: (input) => {
                seenInputs.push(input);
                const dsn = input.env.DATABASE_URL;
                return Effect.succeed(
                  dsn
                    ? [
                        {
                          id: "postgres" as const,
                          command: "npx",
                          args: ["-y", "@bytebase/dbhub", "--transport", "stdio", "--readonly"],
                          runtime: "npx" as const,
                          env: { DATABASE_URL: dsn },
                        },
                      ]
                    : [],
                );
              },
            }),
          ),
        ),
      );
    },
  );

  it.effect(
    "forwards scoped MCP session metadata to MarketplaceMcp.servers and re-injects ACP prompts on native-to-team flips",
    () => {
      const seenMarketplaceInputs: MarketplaceMcp.MarketplaceMcpReadInput[] = [];
      const seenPrompts: Array<string> = [];
      return Effect.gen(function* () {
        const noopHandler = () => Effect.void;
        const mockRuntime = {
          handleRequestPermission: noopHandler,
          handleElicitation: noopHandler,
          handleMcpConnect: noopHandler,
          handleMcpMessage: noopHandler,
          handleMcpDisconnect: noopHandler,
          handleMcpNotification: noopHandler,
          handleReadTextFile: noopHandler,
          handleWriteTextFile: noopHandler,
          handleCreateTerminal: noopHandler,
          handleTerminalOutput: noopHandler,
          handleTerminalWaitForExit: noopHandler,
          handleTerminalKill: noopHandler,
          handleTerminalRelease: noopHandler,
          handleSessionUpdate: noopHandler,
          handleElicitationComplete: noopHandler,
          handleUnknownExtRequest: noopHandler,
          handleUnknownExtNotification: noopHandler,
          handleExtRequest: noopHandler,
          handleExtNotification: noopHandler,
          initialize: () => Effect.succeed({ protocolVersion: 1 }),
          start: () =>
            Effect.succeed({
              sessionId: "acp-session-adaptive",
              initializeResult: { protocolVersion: 1 },
              sessionSetupResult: {
                sessionId: "acp-session-adaptive",
                modes: null,
                models: null,
                configOptions: [],
              },
              modelConfigId: undefined,
            }),
          getEvents: () => Stream.empty,
          drainEvents: Effect.void,
          getModeState: Effect.undefined,
          getConfigOptions: Effect.succeed([]),
          configOptionChanges: Stream.empty,
          prompt: (request: {
            readonly prompt: ReadonlyArray<{ readonly type: string; readonly text?: string }>;
          }) => {
            const firstText = request.prompt.find((block) => block.type === "text")?.text ?? "";
            seenPrompts.push(firstText);
            return Effect.succeed({ stopReason: "end_turn" });
          },
          cancel: Effect.void,
          closeSession: () => Effect.succeed({}),
        } as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"];

        const instanceId = ProviderInstanceId.make("acp-adaptive-instance");
        const threadId = ThreadId.make("thread-acp-adaptive-scope");
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        yield* mcpSessions.set({
          environmentId: EnvironmentId.make("env-acp-adaptive"),
          threadId,
          providerSessionId: "session-acp-adaptive",
          providerInstanceId: instanceId,
          endpoint: "http://127.0.0.1:43123/mcp",
          authorizationHeader: "Bearer acp-token",
          browserToolsAvailable: true,
          subagent: true,
          delegatedRole: "coder",
          allowedMarketplaceIds: ["postgres", "deepwiki"],
        });

        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          selfInvocation: {
            command: process.execPath,
            entrypoint: undefined,
          },
          flavor: {
            driver: ProviderDriverKind.make("acpRegistry"),
            capabilities: AcpProviderCapabilitiesV2,
            makeRuntime: () => Effect.succeed(mockRuntime),
          },
        });
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: "/workspace/repo",
        });
        const modelSelection = { instanceId, model: "default", options: [] };
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("session-acp-adaptive"),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });

        const scopedInput = seenMarketplaceInputs.find((entry) => entry.threadId === threadId);
        assert.isDefined(scopedInput);
        assert.equal(scopedInput?.threadId, threadId);
        assert.isTrue(scopedInput?.subagent);
        assert.equal(scopedInput?.role, "coder");
        assert.deepEqual(scopedInput?.allowedMarketplaceIds, ["postgres", "deepwiki"]);

        const now = yield* DateTime.now;
        const appThread = {
          id: threadId,
          projectId: ProjectId.make("project-acp-adaptive"),
          createdBy: "user" as const,
          creationSource: "web" as const,
          title: "ACP adaptive",
          providerInstanceId: instanceId,
          modelSelection,
          runtimeMode: "full-access" as const,
          interactionMode: "default" as const,
          branch: null,
          worktreePath: null,
          activeProviderThreadId: providerThread.id,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        };

        const runTurn = (
          ordinal: number,
          text: string,
          adaptiveInstructions: ProviderAdapter.ProviderAdapterV2TurnInput["adaptiveInstructions"],
        ) =>
          Effect.gen(function* () {
            yield* session.startTurn({
              threadId,
              providerThread,
              modelSelection,
              runtimePolicy,
              runId: RunId.make(`run-acp-adaptive-${ordinal}`),
              runOrdinal: ordinal,
              providerTurnOrdinal: ordinal,
              attemptId: RunAttemptId.make(`attempt-acp-adaptive-${ordinal}`),
              rootNodeId: NodeId.make(`node-acp-adaptive-${ordinal}`),
              appThread,
              adaptiveInstructions,
              message: {
                messageId: MessageId.make(`msg-acp-adaptive-${ordinal}`),
                createdBy: "user",
                creationSource: "web",
                text,
                attachments: [],
              },
            });
            yield* session.events.pipe(
              Stream.takeUntil((event) => event.type === "turn.terminal"),
              Stream.runDrain,
            );
          });

        // Turn 1: native mode strips delegation instructions and ACP MCP fallback.
        yield* runTurn(1, "Fix typo", { resolvedExecutionMode: "native" });
        assert.include(seenPrompts[0] ?? "", "<ec_code_instructions>");
        assert.notInclude(seenPrompts[0] ?? "", "delegate_task");
        assert.notInclude(seenPrompts[0] ?? "", "acp-mcp-call");
        assert.include(seenPrompts[0] ?? "", "ec_checklist");

        // Turn 2: steady-state native turn deduplicates instructions.
        yield* runTurn(2, "Check tests", { resolvedExecutionMode: "native" });
        assert.equal(seenPrompts[1], "Check tests");

        // Turn 3: flipping to team mode re-injects full team delegation instructions.
        yield* runTurn(3, "Coordinate team review", { resolvedExecutionMode: "team" });
        assert.include(seenPrompts[2] ?? "", "<ec_code_instructions>");
        assert.include(seenPrompts[2] ?? "", "delegate_task");
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            IdAllocator.layer,
            McpProviderSessions.layer,
            Layer.succeed(AgentScope, { currentThreadId: () => Effect.undefined } as never),
            Layer.succeed(ProviderHost.ProviderHost, {
              paths: { cwd: "/workspace/repo" },
              resolveAttachmentPath: () => null,
            } as unknown as ProviderHost.ProviderHost["Service"]),
            Layer.succeed(MarketplaceMcp.MarketplaceMcp, {
              servers: (input) => {
                seenMarketplaceInputs.push(input);
                return Effect.succeed([]);
              },
            }),
          ),
        ),
      );
    },
  );
});

describe("AcpAdapterV2 sourceControlEnvironment isolation", () => {
  const makeNoopRuntime = () => {
    const noopHandler = () => Effect.void;
    return {
      handleRequestPermission: noopHandler,
      handleElicitation: noopHandler,
      handleMcpConnect: noopHandler,
      handleMcpMessage: noopHandler,
      handleMcpDisconnect: noopHandler,
      handleMcpNotification: noopHandler,
      handleReadTextFile: noopHandler,
      handleWriteTextFile: noopHandler,
      handleCreateTerminal: noopHandler,
      handleTerminalOutput: noopHandler,
      handleTerminalWaitForExit: noopHandler,
      handleTerminalKill: noopHandler,
      handleTerminalRelease: noopHandler,
      handleSessionUpdate: noopHandler,
      handleElicitationComplete: noopHandler,
      handleUnknownExtRequest: noopHandler,
      handleUnknownExtNotification: noopHandler,
      handleExtRequest: noopHandler,
      handleExtNotification: noopHandler,
      initialize: () => Effect.succeed({ protocolVersion: 1 }),
      start: () =>
        Effect.succeed({
          sessionId: "acp-sc-env-session",
          initializeResult: { protocolVersion: 1 },
          sessionSetupResult: {
            sessionId: "acp-sc-env-session",
            modes: null,
            models: null,
            configOptions: [],
          },
          modelConfigId: undefined,
        }),
      getEvents: () => Stream.empty,
      drainEvents: Effect.void,
      getModeState: Effect.undefined,
      getConfigOptions: Effect.succeed([]),
      configOptionChanges: Stream.empty,
      prompt: () => Effect.succeed({ stopReason: "end_turn" }),
      cancel: Effect.void,
      closeSession: () => Effect.succeed({}),
    } as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"];
  };

  it.effect.each([
    { label: "withholds when flavor does not opt in", isolatesSessionEnvironment: false },
    { label: "forwards redacted separately when flavor opts in", isolatesSessionEnvironment: true },
  ])("$label", ({ isolatesSessionEnvironment }) =>
    Effect.gen(function* () {
      const seenRuntimeInputs: AcpAdapterV2RuntimeInput[] = [];
      const secret = "synthetic-acp-sc-token";
      const adapter = yield* makeAcpAdapterV2({
        instanceId: ProviderInstanceId.make(
          isolatesSessionEnvironment ? "acp-sc-opt-in" : "acp-sc-default",
        ),
        selfInvocation: { command: process.execPath, entrypoint: undefined },
        flavor: {
          driver: ProviderDriverKind.make("acp"),
          capabilities: AcpProviderCapabilitiesV2,
          ...(isolatesSessionEnvironment ? { isolatesSessionEnvironment: true } : {}),
          makeRuntime: (runtimeInput) => {
            seenRuntimeInputs.push(runtimeInput);
            return Effect.succeed(makeNoopRuntime());
          },
        },
      });
      assert.equal(adapter.isolatesSessionEnvironment, isolatesSessionEnvironment);
      const threadId = ThreadId.make("thread-acp-sc-env");
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("session-acp-sc-env"),
        modelSelection: {
          instanceId: adapter.instanceId,
          model: "mock-model",
        },
        runtimePolicy: {
          runtimeMode: "approval-required",
          interactionMode: "default",
          cwd: "/workspace/repo",
        },
        sourceControlEnvironment: {
          GH_TOKEN: Redacted.make(secret),
        },
      });
      yield* session.ensureThread({
        threadId,
        modelSelection: {
          instanceId: adapter.instanceId,
          model: "mock-model",
        },
        runtimePolicy: {
          runtimeMode: "approval-required",
          interactionMode: "default",
          cwd: "/workspace/repo",
        },
      });
      assert.equal(seenRuntimeInputs.length, 1);
      const runtimeInput = seenRuntimeInputs[0]!;
      assert.isUndefined(runtimeInput.processEnvironment?.GH_TOKEN);
      if (isolatesSessionEnvironment) {
        assert.isDefined(runtimeInput.sourceControlEnvironment?.GH_TOKEN);
        assert.isTrue(Redacted.isRedacted(runtimeInput.sourceControlEnvironment!.GH_TOKEN));
        assert.notInclude(String(runtimeInput.sourceControlEnvironment!.GH_TOKEN), secret);
        assert.equal(Redacted.value(runtimeInput.sourceControlEnvironment!.GH_TOKEN!), secret);
      } else {
        assert.isUndefined(runtimeInput.sourceControlEnvironment);
      }
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          IdAllocator.layer,
          McpProviderSessions.layer,
          Layer.succeed(AgentScope, { currentThreadId: () => Effect.undefined } as never),
          Layer.succeed(ProviderHost.ProviderHost, {
            paths: { cwd: "/workspace/repo" },
            resolveAttachmentPath: () => null,
          } as unknown as ProviderHost.ProviderHost["Service"]),
          Layer.succeed(MarketplaceMcp.MarketplaceMcp, {
            servers: () => Effect.succeed([]),
          }),
        ),
      ),
    ),
  );
});
