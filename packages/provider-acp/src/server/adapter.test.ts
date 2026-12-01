import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ThreadId,
} from "@egresscode/contracts";
import * as IdAllocator from "@egresscode/provider-core/server/IdAllocator";
import * as MarketplaceMcp from "@egresscode/provider-core/server/MarketplaceMcp";
import * as McpProviderSessions from "@egresscode/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@egresscode/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@egresscode/provider-core/server/ProviderHost";
import { AgentScope } from "@egresscode/shared/AgentScope";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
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
});
