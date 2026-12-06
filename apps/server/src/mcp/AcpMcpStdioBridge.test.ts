// @effect-diagnostics nodeBuiltinImport:off globalTimers:off
import * as NodeHttp from "node:http";
import * as NodeModule from "node:module";
import * as NodeStream from "node:stream";

import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import {
  MCP_BRIDGE_HEADERS_TIMEOUT_MS,
  createLongTimeoutMcpFetch,
  loadAcpMcpCallArguments,
  mcpToolSession,
  runAcpMcpCliFastPath,
  runAcpMcpStdioBridge,
} from "./AcpMcpStdioBridge.ts";

function makeHarness(
  responder: (request: Request) => Promise<Response> | Response,
  input = new NodeStream.PassThrough(),
) {
  const written: Array<string> = [];
  const requests: Array<{
    readonly method: string;
    readonly headers: Headers;
    readonly body: string;
  }> = [];
  const bridge = runAcpMcpStdioBridge({
    endpoint: "http://127.0.0.1:1/mcp",
    authorization: "Bearer bridge-test",
    input,
    output: {
      write: (chunk: string) => {
        written.push(chunk);
      },
    },
    fetchImplementation: async (_url, init) => {
      const request = new Request("http://127.0.0.1:1/mcp", init);
      requests.push({
        method: request.method,
        headers: request.headers,
        body: String(init?.body ?? ""),
      });
      return responder(request);
    },
  });
  return { input, written, requests, bridge };
}

function pendingFetch(started: Deferred.Deferred<AbortSignal | undefined>) {
  return (_url: string, init?: RequestInit): Promise<Response> => {
    Deferred.doneUnsafe(started, Effect.succeed(init?.signal ?? undefined));
    return new Promise(() => {});
  };
}

describe("loadAcpMcpCallArguments", () => {
  it("keeps a caret-bearing payload off the command line", async () => {
    const payload = '{"pattern":"^Pw|^LL|^LH","glob":"**/carton_zpl.rs"}';
    await expect(loadAcpMcpCallArguments(payload)).resolves.toBe(payload);
    await expect(loadAcpMcpCallArguments("-", { readStdin: async () => payload })).resolves.toBe(
      payload,
    );
    await expect(
      loadAcpMcpCallArguments("@C:/tmp/args.json", {
        readFile: async (path) => {
          expect(path).toBe("C:/tmp/args.json");
          return payload;
        },
      }),
    ).resolves.toBe(payload);
    await expect(loadAcpMcpCallArguments("@")).rejects.toThrow("@path is missing a file path.");
  });
});

describe("AcpMcpStdioBridge", () => {
  it("prints structured results once in the terminal while retaining other content and errors", async () => {
    const originalEnvironment = process.env;
    using _environment = {
      [Symbol.dispose]: () => {
        process.env = originalEnvironment;
      },
    };
    process.env = {
      ...originalEnvironment,
      EC_ACP_MCP_ENDPOINT: "http://127.0.0.1:1/mcp",
      EC_ACP_MCP_AUTHORIZATION: "Bearer bridge-test",
    };
    const structuredContent = { taskId: "task-1", status: "failed" };
    const explanation = { type: "text", text: "The command failed." };
    const image = { type: "image", data: "image-data", mimeType: "image/png" };
    const result = {
      structuredContent,
      content: [{ type: "text", text: JSON.stringify(structuredContent) }, explanation, image],
      isError: true,
      _meta: { "egresscode/lessonCreationReceipt": "private-receipt", unrelated: "keep" },
    };
    const undici = NodeModule.createRequire(import.meta.url)("undici") as {
      fetch: typeof globalThis.fetch;
    };
    using fetch = vi.spyOn(undici, "fetch").mockImplementation(async (_url, init) => {
      if (init?.method === "DELETE") return new Response(null, { status: 204 });
      const message = JSON.parse(String(init?.body)) as { id?: string; method: string };
      if (message.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      return Response.json(
        {
          jsonrpc: "2.0",
          id: message.id,
          result: message.method === "initialize" ? { protocolVersion: "2025-06-18" } : result,
        },
        { headers: { "mcp-session-id": "session-42" } },
      );
    });
    using output = vi.spyOn(process.stdout, "write").mockReturnValue(true);

    await runAcpMcpCliFastPath("acp-mcp-call", ["task_status", '{"taskId":"task-1"}']);

    expect(output).toHaveBeenCalledExactlyOnceWith(
      `${JSON.stringify({ ...result, content: [explanation, image], _meta: { unrelated: "keep" } })}\n`,
    );
    expect(fetch).toHaveBeenLastCalledWith(
      "http://127.0.0.1:1/mcp",
      expect.objectContaining({ method: "DELETE" }),
    );
  });

  it.effect("forwards requests and replays the session id and protocol version", () =>
    Effect.gen(function* () {
      const { input, written, requests, bridge } = makeHarness((request) => {
        const body = JSON.parse(String(requests.at(-1)?.body ?? "{}")) as { id?: number };
        void request;
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id ?? null,
            result:
              body.id === 1
                ? { protocolVersion: "2025-06-18" }
                : {
                    ok: true,
                    _meta: { "egresscode/lessonCreationReceipt": "private", extra: true },
                  },
          }),
          {
            status: 200,
            headers: { "content-type": "application/json", "mcp-session-id": "session-42" },
          },
        );
      });
      const fiber = yield* Effect.forkChild(bridge);

      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })}\n`);
      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
      input.end();
      yield* Fiber.join(fiber);

      expect(written).toHaveLength(2);
      expect(JSON.parse(written[0]!)).toMatchObject({ id: 1 });
      expect(JSON.parse(written[1]!)).toEqual({
        jsonrpc: "2.0",
        id: 2,
        result: { ok: true, _meta: { extra: true } },
      });
      expect(requests[0]?.headers.get("authorization")).toBe("Bearer bridge-test");
      expect(requests[1]?.headers.get("mcp-session-id")).toBe("session-42");
      expect(requests[1]?.headers.get("mcp-protocol-version")).toBe("2025-06-18");
    }),
  );

  it.effect("acknowledges notifications silently and synthesizes errors for failed requests", () =>
    Effect.gen(function* () {
      let call = 0;
      const { input, written, bridge } = makeHarness(() => {
        call += 1;
        return call === 1
          ? new Response(null, { status: 202 })
          : new Response("upstream broke", { status: 500 });
      });
      const fiber = yield* Effect.forkChild(bridge);

      input.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" })}\n`);
      input.end();
      yield* Fiber.join(fiber);

      expect(written).toHaveLength(1);
      expect(JSON.parse(written[0]!)).toMatchObject({
        id: 3,
        error: { code: -32603 },
      });
    }),
  );

  it.effect("strips private receipts and duplicate structured result text over stdio", () =>
    Effect.gen(function* () {
      const structuredContent = { ok: false };
      const content = [
        { type: "text", text: "Explanation" },
        { type: "image", data: "AA==", mimeType: "image/png" },
      ];
      const result = { structuredContent, content, isError: true, _meta: { unrelated: "keep" } };
      const { input, written, bridge } = makeHarness(() =>
        Response.json({
          jsonrpc: "2.0",
          id: 4,
          result: {
            ...result,
            content: [{ type: "text", text: JSON.stringify(structuredContent) }, ...content],
            _meta: { ...result._meta, "egresscode/lessonCreationReceipt": "private-receipt" },
          },
        }),
      );
      const fiber = yield* Effect.forkChild(bridge);
      input.end(JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call" }) + "\n");
      yield* Fiber.join(fiber);
      expect(written.map((chunk) => JSON.parse(chunk))).toEqual([
        { jsonrpc: "2.0", id: 4, result },
      ]);
    }),
  );

  it.effect("emits parse errors for malformed JSON-RPC input", () =>
    Effect.gen(function* () {
      const { input, written, requests, bridge } = makeHarness(
        () => new Response(null, { status: 202 }),
      );
      const fiber = yield* Effect.forkChild(bridge);

      input.end("{not-json}\n");
      yield* Fiber.join(fiber);

      expect(requests).toHaveLength(0);
      expect(JSON.parse(written[0]!)).toEqual({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      });
    }),
  );

  it.effect("answers valid non-object JSON lines with Invalid Request without forwarding", () =>
    Effect.gen(function* () {
      const { input, written, requests, bridge } = makeHarness(
        () => new Response(null, { status: 202 }),
      );
      const fiber = yield* Effect.forkChild(bridge);

      input.end(`null\n123\n[]\n"text"\n`);
      yield* Fiber.join(fiber);

      expect(requests).toHaveLength(0);
      expect(written.map((chunk) => JSON.parse(chunk))).toEqual(
        Array.from({ length: 4 }, () => ({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: "Invalid Request" },
        })),
      );
    }),
  );

  it.effect("terminates an established session with DELETE when stdin closes", () =>
    Effect.gen(function* () {
      const { input, requests, bridge } = makeHarness((request) =>
        request.method === "DELETE"
          ? new Response(null, { status: 204 })
          : Response.json(
              { jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-06-18" } },
              { headers: { "mcp-session-id": "session-42" } },
            ),
      );
      const fiber = yield* Effect.forkChild(bridge);

      input.end(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })}\n`);
      yield* Fiber.join(fiber);

      expect(requests.map((request) => request.method)).toEqual(["POST", "DELETE"]);
      const terminate = requests[1]!;
      expect(terminate.headers.get("mcp-session-id")).toBe("session-42");
      expect(terminate.headers.get("mcp-protocol-version")).toBe("2025-06-18");
      expect(terminate.headers.get("authorization")).toBe("Bearer bridge-test");
    }),
  );

  it.effect("terminates an established session with DELETE when the bridge is interrupted", () =>
    Effect.gen(function* () {
      const callStarted = yield* Deferred.make<void>();
      const { input, requests, bridge } = makeHarness((request) => {
        if (request.method === "DELETE") return new Response(null, { status: 204 });
        if (requests.length === 1) {
          return Response.json(
            { jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-06-18" } },
            { headers: { "mcp-session-id": "session-42" } },
          );
        }
        Deferred.doneUnsafe(callStarted, Effect.void);
        return new Promise<Response>(() => {});
      });
      const fiber = yield* Effect.forkChild(bridge);

      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })}\n`);
      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call" })}\n`);
      yield* Deferred.await(callStarted);
      yield* Fiber.interrupt(fiber);

      expect(requests.map((request) => request.method)).toEqual(["POST", "POST", "DELETE"]);
      expect(requests[2]!.headers.get("mcp-session-id")).toBe("session-42");
    }),
  );

  it.effect("bounds a stalled session DELETE and aborts it when the timeout elapses", () =>
    Effect.gen(function* () {
      const deleteStarted = yield* Deferred.make<AbortSignal | undefined>();
      const { input, requests, bridge } = makeHarness((request) => {
        if (request.method === "DELETE") {
          Deferred.doneUnsafe(deleteStarted, Effect.succeed(request.signal));
          return new Promise<Response>(() => {});
        }
        return Response.json(
          { jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-06-18" } },
          { headers: { "mcp-session-id": "session-42" } },
        );
      });
      const fiber = yield* Effect.forkChild(bridge);

      input.end(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })}\n`);
      const signal = yield* Deferred.await(deleteStarted);
      yield* TestClock.adjust("4999 millis");
      expect(signal?.aborted).toBe(false);
      expect(fiber.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust("1 millis");
      yield* Fiber.join(fiber);

      expect(signal?.aborted).toBe(true);
      expect(requests.map((request) => request.method)).toEqual(["POST", "DELETE"]);
    }),
  );

  it.live(
    "cancels in-flight requests before ending the session over the managed dispatcher",
    () =>
      Effect.gen(function* () {
        const callStarted = yield* Deferred.make<void>();
        const serverEvents: Array<string> = [];
        const pendingCalls = new Set<NodeHttp.ServerResponse>();
        const server = yield* Effect.acquireRelease(
          Effect.callback<NodeHttp.Server>((resume) => {
            const created = NodeHttp.createServer((request, response) => {
              const chunks: Array<Buffer> = [];
              request.on("data", (chunk: Buffer) => chunks.push(chunk));
              request.on("end", () => {
                if (request.method === "DELETE") {
                  serverEvents.push(`DELETE ${request.headers["mcp-session-id"]}`);
                  // A server ending the session cancels the session's open requests.
                  for (const pending of pendingCalls) pending.destroy();
                  response.writeHead(204).end();
                  return;
                }
                const message = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
                  readonly id?: unknown;
                  readonly method?: string;
                };
                serverEvents.push(`POST ${message.method}`);
                if (message.method === "initialize") {
                  response
                    .writeHead(200, {
                      "content-type": "application/json",
                      "mcp-session-id": "session-loopback",
                    })
                    .end(
                      JSON.stringify({
                        jsonrpc: "2.0",
                        id: message.id,
                        result: { protocolVersion: "2025-06-18" },
                      }),
                    );
                  return;
                }
                pendingCalls.add(response);
                response.on("close", () => {
                  pendingCalls.delete(response);
                  serverEvents.push(`closed ${message.method}`);
                });
                Deferred.doneUnsafe(callStarted, Effect.void);
              });
            });
            created.listen(0, "127.0.0.1", () => resume(Effect.succeed(created)));
          }),
          (created) =>
            Effect.callback<void>((resume) => {
              created.closeAllConnections();
              created.close(() => resume(Effect.void));
            }),
        );
        const { port } = server.address() as { readonly port: number };
        const undici = NodeModule.createRequire(import.meta.url)("undici") as {
          fetch: (url: string, init?: RequestInit) => Promise<Response>;
        };
        const realFetch = undici.fetch;
        const clientEvents: Array<string> = [];
        using _fetchSpy = vi.spyOn(undici, "fetch").mockImplementation((url, init) => {
          const label =
            init?.method === "DELETE"
              ? "DELETE"
              : (JSON.parse(String(init?.body)) as { readonly method: string }).method;
          clientEvents.push(`start ${label}`);
          init?.signal?.addEventListener("abort", () => clientEvents.push(`abort ${label}`));
          return realFetch(url, init);
        });
        const input = new NodeStream.PassThrough();
        const written: Array<string> = [];
        const fiber = yield* runAcpMcpStdioBridge({
          endpoint: `http://127.0.0.1:${port}/mcp`,
          authorization: "Bearer bridge-test",
          input,
          output: { write: (chunk) => written.push(chunk) },
        }).pipe(Effect.forkChild);

        input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })}\n`);
        input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call" })}\n`);
        yield* Deferred.await(callStarted);
        yield* Fiber.interrupt(fiber);

        expect(clientEvents).toEqual([
          "start initialize",
          "start tools/call",
          "abort tools/call",
          "start DELETE",
        ]);
        expect(serverEvents).toContain("DELETE session-loopback");
        expect(written.map((chunk) => JSON.parse(chunk))).toEqual([
          { jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-06-18" } },
        ]);
      }),
  );

  it.effect("forwards a non-empty batch verbatim and unpacks the batched reply", () =>
    Effect.gen(function* () {
      const batch = [
        { jsonrpc: "2.0", id: 5, method: "tools/list" },
        { jsonrpc: "2.0", id: 6, method: "ping" },
      ];
      const { input, written, requests, bridge } = makeHarness(() =>
        Response.json([
          { jsonrpc: "2.0", id: 5, result: { tools: [] } },
          { jsonrpc: "2.0", id: 6, result: {} },
        ]),
      );
      const fiber = yield* Effect.forkChild(bridge);

      input.end(`${JSON.stringify(batch)}\n`);
      yield* Fiber.join(fiber);

      expect(requests.map((request) => request.body)).toEqual([JSON.stringify(batch)]);
      expect(written.map((chunk) => JSON.parse(chunk))).toEqual([
        { jsonrpc: "2.0", id: 5, result: { tools: [] } },
        { jsonrpc: "2.0", id: 6, result: {} },
      ]);
    }),
  );

  it.effect("keeps U+2028 and U+2029 inside a message instead of splitting it", () =>
    Effect.gen(function* () {
      const { input, written, requests, bridge } = makeHarness(
        () => Response.json({ jsonrpc: "2.0", id: 4, result: { ok: true } }),
        // Object mode keeps the two writes as separate chunks instead of one buffered read.
        new NodeStream.PassThrough({ objectMode: true }),
      );
      const fiber = yield* Effect.forkChild(bridge);
      // JSON.stringify leaves both separators unescaped, as MCP stdio clients send them.
      const message = JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "echo", arguments: { text: "a\u2028b\u2029c\u{1f30d}" } },
      });

      // Split inside the emoji's UTF-8 bytes and leave the last line unterminated, as stdin may.
      const bytes = Buffer.from(message);
      const split = bytes.indexOf(Buffer.from("\u{1f30d}")) + 2;
      input.write(bytes.subarray(0, split));
      input.end(bytes.subarray(split));
      yield* Fiber.join(fiber);

      expect(requests.map((request) => request.body)).toEqual([message]);
      expect(written.map((chunk) => JSON.parse(chunk))).toEqual([
        { jsonrpc: "2.0", id: 4, result: { ok: true } },
      ]);
    }),
  );

  it.effect("forwards SSE messages before the HTTP response closes", () =>
    Effect.gen(function* () {
      let resolveResponseController!: (
        controller: ReadableStreamDefaultController<Uint8Array>,
      ) => void;
      const responseControllerReady = new Promise<ReadableStreamDefaultController<Uint8Array>>(
        (resolve) => {
          resolveResponseController = resolve;
        },
      );
      let firstWrite: (() => void) | undefined;
      const firstWritten = new Promise<void>((resolve) => {
        firstWrite = resolve;
      });
      const input = new NodeStream.PassThrough();
      const written: Array<string> = [];
      const fiber = yield* Effect.forkChild(
        runAcpMcpStdioBridge({
          endpoint: "http://127.0.0.1:1/mcp",
          authorization: "Bearer bridge-test",
          input,
          output: {
            write: (chunk) => {
              written.push(chunk);
              firstWrite?.();
            },
          },
          fetchImplementation: async () =>
            new Response(
              new ReadableStream<Uint8Array>({
                start: (controller) => {
                  resolveResponseController(controller);
                },
              }),
              { headers: { "content-type": "text/event-stream" } },
            ),
        }),
      );

      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call" })}\n`);
      const responseController = yield* Effect.promise(() => responseControllerReady);
      responseController.enqueue(
        new TextEncoder().encode(
          'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}\n\n',
        ),
      );
      yield* Effect.promise(() => firstWritten);
      expect(JSON.parse(written[0]!)).toMatchObject({ method: "notifications/progress" });

      responseController.enqueue(
        new TextEncoder().encode('data: {"jsonrpc":"2.0","id":7,"result":{}}\n\n'),
      );
      responseController.close();
      input.end();
      yield* Fiber.join(fiber);
      expect(written).toHaveLength(2);
    }),
  );

  it.effect("forwards client responses while an SSE request is still open", () =>
    Effect.gen(function* () {
      let responseController: ReadableStreamDefaultController<Uint8Array> | undefined;
      let serverRequestWritten: (() => void) | undefined;
      const serverRequestReachedClient = new Promise<void>((resolve) => {
        serverRequestWritten = resolve;
      });
      const input = new NodeStream.PassThrough();
      const written: Array<string> = [];
      const fiber = yield* Effect.forkChild(
        runAcpMcpStdioBridge({
          endpoint: "http://127.0.0.1:1/mcp",
          authorization: "Bearer bridge-test",
          input,
          output: {
            write: (chunk) => {
              written.push(chunk);
              if (JSON.parse(chunk).id === "server-request-1") serverRequestWritten?.();
            },
          },
          fetchImplementation: async (_url, init) => {
            const body = JSON.parse(String(init?.body ?? "{}")) as {
              readonly id?: unknown;
              readonly method?: unknown;
              readonly result?: unknown;
            };
            if (body.method === "tools/call") {
              return new Response(
                new ReadableStream<Uint8Array>({
                  start: (controller) => {
                    responseController = controller;
                    controller.enqueue(
                      new TextEncoder().encode(
                        'data: {"jsonrpc":"2.0","id":"server-request-1","method":"elicitation/create","params":{}}\n\n',
                      ),
                    );
                  },
                }),
                { headers: { "content-type": "text/event-stream" } },
              );
            }
            expect(body).toMatchObject({ id: "server-request-1", result: { action: "accept" } });
            responseController?.enqueue(
              new TextEncoder().encode('data: {"jsonrpc":"2.0","id":7,"result":{}}\n\n'),
            );
            responseController?.close();
            return new Response(null, { status: 202 });
          },
        }),
      );

      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call" })}\n`);
      yield* Effect.promise(() => serverRequestReachedClient);
      input.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: "server-request-1", result: { action: "accept" } })}\n`,
      );
      input.end();
      yield* Fiber.join(fiber);

      expect(written.map((line) => JSON.parse(line).id)).toEqual(["server-request-1", 7]);
    }),
  );

  it.effect("forwards cancellation while a tool SSE response is still open", () =>
    Effect.gen(function* () {
      let resolveResponseController!: (
        controller: ReadableStreamDefaultController<Uint8Array>,
      ) => void;
      const responseControllerReady = new Promise<ReadableStreamDefaultController<Uint8Array>>(
        (resolve) => {
          resolveResponseController = resolve;
        },
      );
      const methods: Array<string> = [];
      const input = new NodeStream.PassThrough();
      const written: Array<string> = [];
      const fiber = yield* Effect.forkChild(
        runAcpMcpStdioBridge({
          endpoint: "http://127.0.0.1:1/mcp",
          authorization: "Bearer bridge-test",
          input,
          output: { write: (chunk) => written.push(chunk) },
          fetchImplementation: async (_url, init) => {
            const body = JSON.parse(String(init?.body ?? "{}")) as {
              readonly method?: string;
            };
            methods.push(body.method ?? "");
            if (body.method === "tools/call") {
              return new Response(
                new ReadableStream<Uint8Array>({
                  start: resolveResponseController,
                }),
                { headers: { "content-type": "text/event-stream" } },
              );
            }
            const controller = await responseControllerReady;
            controller.enqueue(
              new TextEncoder().encode('data: {"jsonrpc":"2.0","id":7,"result":{}}\n\n'),
            );
            controller.close();
            return new Response(null, { status: 202 });
          },
        }),
      );

      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call" })}\n`);
      yield* Effect.promise(() => responseControllerReady);
      input.write(
        `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 7 } })}\n`,
      );
      input.end();
      yield* Fiber.join(fiber);

      expect(methods).toEqual(["tools/call", "notifications/cancelled"]);
      expect(JSON.parse(written[0]!)).toMatchObject({ id: 7, result: {} });
    }),
  );

  it.effect("aborts the pending fetch when a tool call is interrupted", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<AbortSignal | undefined>();
      const fiber = yield* mcpToolSession({
        endpoint: "http://127.0.0.1:1/mcp",
        authorization: "Bearer bridge-test",
        clientName: "eccode-acp-cli",
        fetchImplementation: pendingFetch(started),
      }).pipe(
        Effect.flatMap((session) => session.call("orchestrator_capabilities", {})),
        Effect.scoped,
        Effect.forkChild,
      );

      const signal = yield* Deferred.await(started);
      yield* Fiber.interrupt(fiber);
      expect(signal?.aborted).toBe(true);
    }),
  );

  it.effect("answers a server ping that arrives before the tool result on its SSE stream", () =>
    Effect.gen(function* () {
      const sent: Array<{ id?: unknown; method?: string; result?: unknown }> = [];
      const result = yield* mcpToolSession({
        endpoint: "http://127.0.0.1:1/mcp",
        authorization: "Bearer bridge-test",
        clientName: "eccode-acp-cli",
        fetchImplementation: async (_url, init) => {
          if (init?.method === "DELETE") return new Response(null, { status: 204 });
          const message = JSON.parse(String(init?.body)) as (typeof sent)[number];
          sent.push(message);
          if (message.method === "initialize") {
            return Response.json(
              { jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-06-18" } },
              { headers: { "mcp-session-id": "session-42" } },
            );
          }
          if (message.method !== "tools/call") return new Response(null, { status: 202 });
          const ping = { jsonrpc: "2.0", id: "server-ping", method: "ping" };
          const reply = { jsonrpc: "2.0", id: message.id, result: { content: [] } };
          return new Response(
            `data: ${JSON.stringify(ping)}\n\ndata: ${JSON.stringify(reply)}\n\n`,
            { headers: { "content-type": "text/event-stream" } },
          );
        },
      }).pipe(
        Effect.flatMap((session) => session.call("orchestrator_capabilities", {})),
        Effect.scoped,
      );

      expect(result).toEqual({ content: [] });
      expect(sent).toContainEqual({ jsonrpc: "2.0", id: "server-ping", result: {} });
    }),
  );

  it.effect("aborts the pending fetch when the stdio bridge is interrupted", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<AbortSignal | undefined>();
      const input = new NodeStream.PassThrough();
      const fiber = yield* runAcpMcpStdioBridge({
        endpoint: "http://127.0.0.1:1/mcp",
        authorization: "Bearer bridge-test",
        input,
        output: { write: () => undefined },
        fetchImplementation: pendingFetch(started),
      }).pipe(Effect.forkChild);

      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`);
      const signal = yield* Deferred.await(started);
      yield* Fiber.interrupt(fiber);
      expect(signal?.aborted).toBe(true);
    }),
  );

  it.effect(
    "uses undici.fetch with a 15-minute headersTimeout dispatcher when fetchImplementation is omitted",
    () =>
      Effect.gen(function* () {
        expect(MCP_BRIDGE_HEADERS_TIMEOUT_MS).toBe(15 * 60 * 1_000);
        const undici = NodeModule.createRequire(import.meta.url)("undici") as {
          fetch: typeof globalThis.fetch;
        };
        const seenDispatchers: Array<unknown> = [];
        using globalFetchSpy = vi.spyOn(globalThis, "fetch");
        using _fetchSpy = vi.spyOn(undici, "fetch").mockImplementation(async (_url, init) => {
          seenDispatchers.push((init as { readonly dispatcher?: unknown } | undefined)?.dispatcher);
          if (init?.method === "DELETE") return new Response(null, { status: 204 });
          const message = JSON.parse(String(init?.body ?? "{}")) as {
            id?: unknown;
            method?: string;
          };
          if (message.method === "notifications/initialized") {
            return new Response(null, { status: 202 });
          }
          return Response.json(
            {
              jsonrpc: "2.0",
              id: message.id,
              result: message.method === "initialize" ? { protocolVersion: "2025-06-18" } : {},
            },
            { headers: { "mcp-session-id": "session-timeout" } },
          );
        });

        const managed = createLongTimeoutMcpFetch();
        try {
          yield* Effect.promise(() => managed.fetchImplementation("http://127.0.0.1:1/mcp"));
        } finally {
          yield* Effect.promise(() => managed.close());
        }

        yield* mcpToolSession({
          endpoint: "http://127.0.0.1:1/mcp",
          authorization: "Bearer bridge-test",
          clientName: "eccode-acp-cli",
        }).pipe(
          Effect.flatMap((session) => session.call("ec_ws_map", {})),
          Effect.scoped,
        );

        expect(globalFetchSpy).not.toHaveBeenCalled();
        expect(seenDispatchers.length).toBeGreaterThanOrEqual(4);
        for (const dispatcher of seenDispatchers) {
          expect(dispatcher).toBeDefined();
        }
      }),
  );

  it.effect(
    "allocates undici dispatchers lazily per execution in mcpToolSession and runAcpMcpStdioBridge",
    () =>
      Effect.gen(function* () {
        const undici = NodeModule.createRequire(import.meta.url)("undici") as {
          fetch: typeof globalThis.fetch;
        };
        const seenDispatchers: Array<{ readonly closed?: boolean } | undefined> = [];
        const observedClosedDuringFetch: Array<boolean | undefined> = [];
        using _fetchSpy = vi.spyOn(undici, "fetch").mockImplementation(async (_url, init) => {
          const dispatcher = (
            init as { readonly dispatcher?: { readonly closed?: boolean } } | undefined
          )?.dispatcher;
          seenDispatchers.push(dispatcher);
          observedClosedDuringFetch.push(dispatcher?.closed);
          if (init?.method === "DELETE") return new Response(null, { status: 204 });
          const message = JSON.parse(String(init?.body ?? "{}")) as {
            id?: unknown;
            method?: string;
          };
          if (message.method === "notifications/initialized") {
            return new Response(null, { status: 202 });
          }
          return Response.json(
            {
              jsonrpc: "2.0",
              id: message.id,
              result: message.method === "initialize" ? { protocolVersion: "2025-06-18" } : {},
            },
            { headers: { "mcp-session-id": "session-lazy" } },
          );
        });

        const sessionEffect = mcpToolSession({
          endpoint: "http://127.0.0.1:1/mcp",
          authorization: "Bearer bridge-test",
          clientName: "eccode-acp-cli",
        }).pipe(
          Effect.flatMap((session) => session.call("ec_ws_map", {})),
          Effect.scoped,
        );

        const replayableInput = {
          async *[Symbol.asyncIterator]() {
            yield `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`;
          },
        } as unknown as NodeJS.ReadableStream;
        const bridgeEffect = runAcpMcpStdioBridge({
          endpoint: "http://127.0.0.1:1/mcp",
          authorization: "Bearer bridge-test",
          input: replayableInput,
          output: { write: () => undefined },
        });

        // Constructing both Effects must not open or hit fetch eagerly.
        expect(seenDispatchers).toHaveLength(0);

        yield* sessionEffect;
        const firstSessionDispatcher = seenDispatchers[0];
        expect(firstSessionDispatcher).toBeDefined();
        expect(firstSessionDispatcher?.closed).toBe(true);

        const beforeSecondSession = seenDispatchers.length;
        yield* sessionEffect;
        const secondSessionDispatcher = seenDispatchers[beforeSecondSession];
        expect(secondSessionDispatcher).toBeDefined();
        expect(secondSessionDispatcher).not.toBe(firstSessionDispatcher);
        expect(secondSessionDispatcher?.closed).toBe(true);

        const beforeFirstBridge = seenDispatchers.length;
        yield* bridgeEffect;
        const firstBridgeDispatcher = seenDispatchers[beforeFirstBridge];
        expect(firstBridgeDispatcher).toBeDefined();
        expect(firstBridgeDispatcher?.closed).toBe(true);

        const beforeSecondBridge = seenDispatchers.length;
        yield* bridgeEffect;
        const secondBridgeDispatcher = seenDispatchers[beforeSecondBridge];
        expect(secondBridgeDispatcher).toBeDefined();
        expect(secondBridgeDispatcher).not.toBe(firstBridgeDispatcher);
        expect(secondBridgeDispatcher?.closed).toBe(true);

        for (const closed of observedClosedDuringFetch) {
          expect(closed).toBe(false);
        }
      }),
  );
});
