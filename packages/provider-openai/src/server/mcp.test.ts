// @effect-diagnostics nodeBuiltinImport:off -- Test fixture runs a loopback Node HTTP server.
import * as NodeHttp from "node:http";
import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@egresscode/contracts";
import * as McpProviderSessions from "@egresscode/provider-core/server/McpProviderSessions";
import { MCP_TOOL_EXPOSURE_HEADER } from "@egresscode/provider-core/server/mcpSession";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import {
  formatMcpToolResultForOpenAI,
  makeOpenAIMcpClient,
  OPENAI_MCP_PROTOCOL_VERSION,
} from "./mcp.ts";

interface RecordedMcpRequest {
  readonly method: string;
  readonly httpMethod: string;
  readonly headers: NodeHttp.IncomingHttpHeaders;
  readonly body: Record<string, unknown> | null;
}

const startLoopbackMcpServer = (
  handler: (req: RecordedMcpRequest, res: NodeHttp.ServerResponse) => void,
) =>
  Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<{
          readonly endpoint: string;
          readonly server: NodeHttp.Server;
          readonly requests: Array<RecordedMcpRequest>;
        }>((resolve) => {
          const requests: Array<RecordedMcpRequest> = [];
          const server = NodeHttp.createServer((req, res) => {
            let raw = "";
            req.on("data", (chunk) => {
              raw += String(chunk);
            });
            req.on("end", () => {
              let parsed: Record<string, unknown> | null = null;
              if (raw.trim().length > 0) {
                try {
                  parsed = JSON.parse(raw) as Record<string, unknown>;
                } catch {
                  parsed = null;
                }
              }
              const recorded: RecordedMcpRequest = {
                httpMethod: req.method ?? "POST",
                method: typeof parsed?.method === "string" ? parsed.method : "",
                headers: req.headers,
                body: parsed,
              };
              requests.push(recorded);
              handler(recorded, res);
            });
          });
          server.listen(0, "127.0.0.1", () => {
            const addr = server.address();
            const port = typeof addr === "object" && addr ? addr.port : 0;
            resolve({ endpoint: `http://127.0.0.1:${port}/mcp`, server, requests });
          });
        }),
    ),
    ({ server }) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            server.close(() => resolve());
          }),
      ),
  );

function createTestAbortController(): AbortController {
  return new AbortController();
}

describe("OpenAI authenticated EC MCP client", () => {
  it.effect(
    "performs 2025-06-18 deferred handshake, paged tools/list, SSE responses, tool_search re-list, and enforces listed catalog",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let searchLoaded = false;
          const server = yield* startLoopbackMcpServer((req, res) => {
            const id = req.body?.id;
            if (req.httpMethod === "DELETE") {
              res.writeHead(204);
              res.end();
              return;
            }
            if (req.method === "initialize") {
              res.writeHead(200, {
                "content-type": "application/json",
                "mcp-session-id": "mcp-sess-1",
              });
              res.end(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id,
                  result: { protocolVersion: OPENAI_MCP_PROTOCOL_VERSION, capabilities: {} },
                }),
              );
              return;
            }
            if (req.method === "notifications/initialized") {
              res.writeHead(202);
              res.end();
              return;
            }
            if (req.method === "tools/list") {
              const cursor = (req.body?.params as { cursor?: string } | undefined)?.cursor;
              if (!cursor) {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id,
                    result: {
                      tools: [
                        {
                          name: "ec_ws_read",
                          description: "Read files",
                          inputSchema: { type: "object", properties: { path: { type: "string" } } },
                        },
                      ],
                      nextCursor: "page-2",
                    },
                  }),
                );
                return;
              }
              res.writeHead(200, { "content-type": "text/event-stream" });
              const tools = [
                {
                  name: "tool_search",
                  description: "Search deferred tools",
                  inputSchema: { type: "object", properties: { query: { type: "string" } } },
                },
                ...(searchLoaded
                  ? [
                      {
                        name: "ec_diff",
                        description: "Show git diff",
                        inputSchema: { type: "object", properties: {} },
                      },
                    ]
                  : []),
              ];
              res.end(`data: ${JSON.stringify({ jsonrpc: "2.0", id, result: { tools } })}\n\n`);
              return;
            }
            if (req.method === "tools/call") {
              const name = (req.body?.params as { name?: string } | undefined)?.name;
              if (name === "tool_search") {
                searchLoaded = true;
                res.writeHead(200, { "content-type": "application/json" });
                res.end(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id,
                    result: { content: [{ type: "text", text: "Loaded ec_diff" }] },
                  }),
                );
                return;
              }
              res.writeHead(200, { "content-type": "application/json" });
              res.end(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id,
                  result: { content: [{ type: "text", text: `ran:${name}` }] },
                }),
              );
              return;
            }
            res.writeHead(404);
            res.end();
          });

          const sessions = yield* McpProviderSessions.McpProviderSessions;
          const threadId = ThreadId.make("thread-mcp-1");
          const instanceId = ProviderInstanceId.make("openai");
          yield* sessions.set({
            environmentId: EnvironmentId.make("env-1"),
            threadId,
            providerSessionId: "prov-sess-1",
            providerInstanceId: instanceId,
            endpoint: server.endpoint,
            authorizationHeader: "Bearer secret-mcp-token-12345",
            browserToolsAvailable: false,
          });

          const client = yield* makeOpenAIMcpClient({ threadId, instanceId });
          const init = yield* client.ensureInitialized();
          assert.deepStrictEqual(
            init.tools.map((t) => t.name),
            ["ec_ws_read", "tool_search"],
          );

          const initReq = server.requests.find((r) => r.method === "initialize");
          assert.strictEqual(initReq?.headers["mcp-protocol-version"], OPENAI_MCP_PROTOCOL_VERSION);
          assert.strictEqual(initReq?.headers[MCP_TOOL_EXPOSURE_HEADER], "deferred");
          assert.strictEqual(initReq?.headers.authorization, "Bearer secret-mcp-token-12345");

          // Calling an unlisted tool fails closed before sending tools/call.
          const unlistedErr = yield* Effect.flip(
            client.callTool({ name: "ec_diff", arguments: {} }),
          );
          assert.strictEqual(unlistedErr.code, "tool_not_listed");

          // tool_search triggers automatic tools/list refresh so ec_diff becomes callable.
          const searchOutcome = yield* client.callTool({
            name: "tool_search",
            arguments: { query: "diff" },
          });
          assert.deepStrictEqual(
            searchOutcome.refreshedTools?.map((t) => t.name),
            ["ec_ws_read", "tool_search", "ec_diff"],
          );

          const diffOutcome = yield* client.callTool({ name: "ec_diff", arguments: {} });
          assert.strictEqual(formatMcpToolResultForOpenAI(diffOutcome.result), "ran:ec_diff");

          // Credential rotation mismatch after approval is rejected.
          const rotatedErr = yield* Effect.flip(
            client.callTool({
              name: "ec_diff",
              arguments: {},
              expectedProviderSessionId: "stale-prov-sess",
            }),
          );
          assert.strictEqual(rotatedErr.code, "credential_mismatch");

          yield* client.close;
          assert.isTrue(server.requests.some((r) => r.httpMethod === "DELETE"));
        }),
      ).pipe(Effect.provide(McpProviderSessions.layer)),
  );

  it.effect(
    "rejects non-loopback endpoints and mismatched instance identity, and redacts bearer/API tokens",
    () =>
      Effect.gen(function* () {
        const sessions = yield* McpProviderSessions.McpProviderSessions;
        const threadId = ThreadId.make("thread-mcp-bad");
        const instanceId = ProviderInstanceId.make("openai");

        yield* sessions.set({
          environmentId: EnvironmentId.make("env-1"),
          threadId,
          providerSessionId: "prov-sess-bad",
          providerInstanceId: instanceId,
          endpoint: "https://evil.example.com/mcp",
          authorizationHeader: "Bearer tok-abcdef123456",
          browserToolsAvailable: false,
        });

        const client = yield* makeOpenAIMcpClient({ threadId, instanceId });
        const badEndpoint = yield* Effect.flip(client.ensureInitialized());
        assert.strictEqual(badEndpoint.code, "invalid_endpoint");

        yield* sessions.set({
          environmentId: EnvironmentId.make("env-1"),
          threadId,
          providerSessionId: "prov-sess-wrong",
          providerInstanceId: ProviderInstanceId.make("codex"),
          endpoint: "http://127.0.0.1:9999/mcp",
          authorizationHeader: "Bearer tok-abcdef123456",
          browserToolsAvailable: false,
        });
        const wrongInstance = yield* Effect.flip(client.ensureInitialized());
        assert.strictEqual(wrongInstance.code, "credential_mismatch");

        const formatted = formatMcpToolResultForOpenAI(
          {
            content: [
              {
                type: "text",
                text: "Header Bearer tok-abcdef123456 and key sk-proj_secret1234567890",
              },
            ],
          },
          { secretHeader: "Bearer tok-abcdef123456" },
        );
        assert.notInclude(formatted, "tok-abcdef123456");
        assert.notInclude(formatted, "sk-proj_secret1234567890");
      }).pipe(Effect.provide(McpProviderSessions.layer)),
  );

  it.effect(
    "allows tools/call to outlast 30s with single dispatch while preserving short initialize/tools/list timeouts, managed fetch close, AbortSignal, and uncertain outcome classification",
    () =>
      Effect.gen(function* () {
        const sessions = yield* McpProviderSessions.McpProviderSessions;
        const threadId = ThreadId.make("thread-mcp-long");
        const instanceId = ProviderInstanceId.make("openai");
        yield* sessions.set({
          environmentId: EnvironmentId.make("env-1"),
          threadId,
          providerSessionId: "prov-sess-long",
          providerInstanceId: instanceId,
          endpoint: "http://127.0.0.1:43210/mcp",
          authorizationHeader: "Bearer secret-long-token-9999",
          browserToolsAvailable: false,
        });

        let managedClosed = 0;
        let toolCallDispatches = 0;
        let releaseToolCall!: (response: Response) => void;
        let rejectToolCall!: (err: unknown) => void;
        let toolCallStartedResolve!: () => void;
        const toolCallStarted = new Promise<void>((resolve) => {
          toolCallStartedResolve = resolve;
        });

        const client = yield* makeOpenAIMcpClient({
          threadId,
          instanceId,
          createManagedFetch: () => ({
            fetch: async (_input, init) => {
              if (init?.method === "DELETE") {
                return new Response(null, { status: 204 });
              }
              const payload = JSON.parse(String(init?.body ?? "{}")) as {
                id?: number;
                method?: string;
                params?: Record<string, unknown>;
              };
              if (payload.method === "initialize") {
                return Response.json(
                  {
                    jsonrpc: "2.0",
                    id: payload.id,
                    result: { protocolVersion: OPENAI_MCP_PROTOCOL_VERSION, capabilities: {} },
                  },
                  { headers: { "mcp-session-id": "mcp-long-sess" } },
                );
              }
              if (payload.method === "notifications/initialized") {
                return new Response(null, { status: 202 });
              }
              if (payload.method === "tools/list") {
                return Response.json({
                  jsonrpc: "2.0",
                  id: payload.id,
                  result: {
                    tools: [
                      {
                        name: "ec_verify",
                        description: "Long running verification",
                        inputSchema: { type: "object", properties: {} },
                      },
                    ],
                  },
                });
              }
              if (payload.method === "tools/call") {
                toolCallDispatches += 1;
                toolCallStartedResolve();
                return await new Promise<Response>((resolve, reject) => {
                  releaseToolCall = resolve;
                  rejectToolCall = reject;
                  init?.signal?.addEventListener(
                    "abort",
                    () => {
                      const abortError = new Error("Aborted");
                      abortError.name = "AbortError";
                      reject(abortError);
                    },
                    { once: true },
                  );
                });
              }
              return new Response(null, { status: 404 });
            },
            close: async () => {
              managedClosed += 1;
            },
          }),
        });

        yield* client.ensureInitialized();

        // 1) tools/call running past 30s does NOT time out and dispatches only once.
        const callFiber = yield* Effect.forkChild(
          client.callTool({ name: "ec_verify", arguments: {} }),
        );
        yield* Effect.promise(() => toolCallStarted);
        yield* TestClock.adjust(Duration.seconds(45));
        assert.strictEqual(toolCallDispatches, 1);

        releaseToolCall(
          Response.json({
            jsonrpc: "2.0",
            id: 3,
            result: { content: [{ type: "text", text: "verified-after-45s" }] },
          }),
        );
        const callResult = yield* Fiber.join(callFiber);
        assert.strictEqual(formatMcpToolResultForOpenAI(callResult.result), "verified-after-45s");
        assert.strictEqual(toolCallDispatches, 1);

        // 2) AbortSignal cancellation on tools/call sets uncertainOutcome: true.
        const abortController = createTestAbortController();
        let secondStartedResolve!: () => void;
        const secondStarted = new Promise<void>((resolve) => {
          secondStartedResolve = resolve;
        });
        toolCallStartedResolve = secondStartedResolve;
        const abortFiber = yield* Effect.forkChild(
          client.callTool({
            name: "ec_verify",
            arguments: {},
            signal: abortController.signal,
          }),
        );
        yield* Effect.promise(() => secondStarted);
        abortController.abort();
        const abortedErr = yield* Effect.flip(Fiber.join(abortFiber));
        assert.strictEqual(abortedErr.code, "aborted");
        assert.isTrue(abortedErr.uncertainOutcome);

        // 3) Transport disconnect mid-call sets uncertainOutcome: true.
        let thirdStartedResolve!: () => void;
        const thirdStarted = new Promise<void>((resolve) => {
          thirdStartedResolve = resolve;
        });
        toolCallStartedResolve = thirdStartedResolve;
        const disconnectFiber = yield* Effect.forkChild(
          client.callTool({ name: "ec_verify", arguments: {} }),
        );
        yield* Effect.promise(() => thirdStarted);
        rejectToolCall(new Error("socket hang up"));
        const transportErr = yield* Effect.flip(Fiber.join(disconnectFiber));
        assert.strictEqual(transportErr.code, "transport_error");
        assert.isTrue(transportErr.uncertainOutcome);

        // Closing the client closes the managed fetch dispatcher.
        yield* client.close;
        assert.strictEqual(managedClosed, 1);

        // 4) Control RPC (initialize) still enforces the 30s timeout deterministically.
        const slowInitClient = yield* makeOpenAIMcpClient({
          threadId,
          instanceId,
          fetchImpl: (_input, init) =>
            new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener(
                "abort",
                () => {
                  const err = new Error("Aborted");
                  err.name = "AbortError";
                  reject(err);
                },
                { once: true },
              );
            }),
        });
        const initFiber = yield* Effect.forkChild(slowInitClient.ensureInitialized());
        yield* TestClock.adjust(Duration.seconds(31));
        const initErr = yield* Effect.flip(Fiber.join(initFiber));
        assert.strictEqual(initErr.code, "aborted");
        assert.isUndefined(initErr.uncertainOutcome);
      }).pipe(Effect.provide(McpProviderSessions.layer)),
  );

  it.effect(
    "aborts a stalled MCP SSE tool-call response stream on caller AbortSignal and cancels the body reader without a 30s limit",
    () =>
      Effect.gen(function* () {
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const threadId = ThreadId.make("thread-mcp-stalled-sse");
        const instanceId = ProviderInstanceId.make("openai");
        yield* mcpSessions.set({
          environmentId: EnvironmentId.make("env-1"),
          threadId,
          providerSessionId: "ps-mcp-stalled",
          providerInstanceId: instanceId,
          endpoint: "http://127.0.0.1:43219/mcp",
          authorizationHeader: "Bearer mcp-stalled-secret-token",
          browserToolsAvailable: false,
        });

        let bodyCancelled = false;
        let streamOpenedResolve!: () => void;
        const streamOpened = new Promise<void>((resolve) => {
          streamOpenedResolve = resolve;
        });

        const client = yield* makeOpenAIMcpClient({
          threadId,
          instanceId,
          fetchImpl: async (_input, init) => {
            const payload = JSON.parse(String(init?.body ?? "{}")) as {
              id?: number;
              method?: string;
            };
            if (payload.method === "initialize") {
              return Response.json(
                { jsonrpc: "2.0", id: payload.id, result: { protocolVersion: "2025-06-18" } },
                { headers: { "mcp-session-id": "mcp-stalled-sess" } },
              );
            }
            if (payload.method === "notifications/initialized") {
              return new Response(null, { status: 202 });
            }
            if (payload.method === "tools/list") {
              return Response.json({
                jsonrpc: "2.0",
                id: payload.id,
                result: {
                  tools: [
                    {
                      name: "ec_verify",
                      description: "Long running verification",
                      inputSchema: { type: "object", properties: {} },
                    },
                  ],
                },
              });
            }
            if (payload.method === "tools/call") {
              // Simulate HTTP 200 SSE response that sends headers and stalls before yielding JSON-RPC result.
              const stalledStream = new ReadableStream<Uint8Array>({
                start() {
                  streamOpenedResolve();
                },
                cancel() {
                  bodyCancelled = true;
                },
              });
              return new Response(stalledStream, {
                status: 200,
                headers: { "content-type": "text/event-stream" },
              });
            }
            return new Response(null, { status: 404 });
          },
        });

        yield* client.ensureInitialized();
        const abortController = createTestAbortController();
        const callFiber = yield* Effect.forkChild(
          client.callTool({
            name: "ec_verify",
            arguments: {},
            signal: abortController.signal,
          }),
        );
        yield* Effect.promise(() => streamOpened);
        // Still waiting past 30s (no 30s default limit on tools/call).
        yield* TestClock.adjust(Duration.seconds(45));
        abortController.abort();
        const abortedErr = yield* Effect.flip(Fiber.join(callFiber));
        assert.strictEqual(abortedErr.code, "aborted");
        assert.isTrue(abortedErr.uncertainOutcome);
        assert.isTrue(bodyCancelled);
        yield* client.close;
      }).pipe(Effect.provide(McpProviderSessions.layer)),
  );
});
