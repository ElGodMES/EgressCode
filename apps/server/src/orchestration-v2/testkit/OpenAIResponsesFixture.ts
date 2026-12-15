// @effect-diagnostics nodeBuiltinImport:off -- Loopback Node HTTP/SSE server fixture for the official OpenAI SDK.
// @effect-diagnostics globalFetch:off -- Fixture wraps native fetch to enforce strict loopback origin and redirect:error for the official OpenAI SDK.
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import type { OpenAISdkTestTransport } from "@egresscode/provider-openai/server";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

export class OpenAIResponsesFixtureError extends Schema.TaggedError<
  OpenAIResponsesFixtureError,
  { readonly brand: unique symbol }
>()("OpenAIResponsesFixtureError", {
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }
}

export interface RecordedOpenAIRequest {
  readonly index: number;
  readonly method: string;
  readonly path: string;
  readonly query: string;
  readonly body: unknown;
}

export interface ScriptedOpenAIModelEntry {
  readonly id: string;
  readonly created?: number | undefined;
  readonly owned_by?: string | undefined;
  readonly shutdown_date?: string | null | undefined;
}

export interface ScriptedOpenAIUsage {
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly total_tokens?: number | undefined;
  readonly input_tokens_details?: {
    readonly cached_tokens?: number | undefined;
  };
  readonly output_tokens_details?: {
    readonly reasoning_tokens?: number | undefined;
  };
}

export interface ScriptedOpenAIFunctionCall {
  readonly id?: string | undefined;
  readonly call_id: string;
  readonly name: string;
  readonly arguments: string;
}

export type ScriptedOpenAIHttpResponse =
  | {
      readonly kind: "json";
      readonly status?: number | undefined;
      readonly headers?: Readonly<Record<string, string>> | undefined;
      readonly body: unknown;
    }
  | {
      readonly kind: "raw";
      readonly status: number;
      readonly headers?: Readonly<Record<string, string>> | undefined;
      readonly body: string;
    }
  | {
      readonly kind: "redirect";
      readonly status?: 301 | 302 | 303 | 307 | 308 | undefined;
      readonly location: string;
    }
  | {
      readonly kind: "sse";
      readonly status?: number | undefined;
      readonly events: ReadonlyArray<Record<string, unknown>>;
    }
  | {
      readonly kind: "stalled_sse";
      readonly gateId?: string | undefined;
      readonly initialEvents: ReadonlyArray<Record<string, unknown>>;
      readonly afterReleaseEvents?: ReadonlyArray<Record<string, unknown>> | undefined;
      readonly destroyOnRelease?: boolean | undefined;
    };

export type OpenAIScriptHandler = (
  request: RecordedOpenAIRequest,
) => ScriptedOpenAIHttpResponse | Promise<ScriptedOpenAIHttpResponse>;

export interface OpenAIResponsesFixtureScript {
  readonly models?:
    | ReadonlyArray<ScriptedOpenAIModelEntry>
    | ReadonlyArray<ScriptedOpenAIHttpResponse>
    | OpenAIScriptHandler
    | undefined;
  readonly inputTokens?:
    | number
    | ReadonlyArray<number | ScriptedOpenAIHttpResponse>
    | OpenAIScriptHandler
    | undefined;
  readonly responses: ReadonlyArray<ScriptedOpenAIHttpResponse> | OpenAIScriptHandler;
  readonly timeoutMs?: number | undefined;
}

export interface OpenAIResponsesFixture {
  readonly baseURL: string;
  readonly transport: OpenAISdkTestTransport;
  readonly requests: ReadonlyArray<RecordedOpenAIRequest>;
  readonly release: (gateId?: string) => Effect.Effect<void>;
  readonly awaitStreamStarted: (gateId?: string) => Effect.Effect<void>;
  readonly awaitStreamClosed: (gateId?: string) => Effect.Effect<void>;
  readonly closed: Deferred.Deferred<void>;
}

const DEFAULT_MODELS: ReadonlyArray<ScriptedOpenAIModelEntry> = [
  { id: "gpt-6-luna", created: 1_750_000_000, owned_by: "openai" },
  { id: "gpt-6.1-terra", created: 1_750_000_001, owned_by: "openai" },
  { id: "gpt-6.2-sol", created: 1_750_000_002, owned_by: "openai" },
  { id: "gpt-6.3-astra", created: 1_750_000_003, owned_by: "openai" },
];

export function formatSseEvent(event: Record<string, unknown>): string {
  const type = typeof event.type === "string" ? event.type : "message";
  return `event: ${type}\ndata: ${JSON.stringify(event)}\n\n`;
}

export function makeTextSseEvents(input: {
  readonly responseId: string;
  readonly model?: string | undefined;
  readonly text: string;
  readonly deltaChunks?: ReadonlyArray<string> | undefined;
  readonly usage: ScriptedOpenAIUsage;
  readonly itemId?: string | undefined;
}): ReadonlyArray<Record<string, unknown>> {
  const itemId = input.itemId ?? `msg_${input.responseId}`;
  const chunks = input.deltaChunks ?? (input.text.length > 0 ? [input.text] : []);
  const events: Array<Record<string, unknown>> = [];
  let seq = 1;
  events.push({
    type: "response.created",
    sequence_number: seq++,
    response: {
      id: input.responseId,
      model: input.model ?? "gpt-6-luna",
      status: "in_progress",
      output: [],
    },
  });
  for (const delta of chunks) {
    events.push({
      type: "response.output_text.delta",
      sequence_number: seq++,
      item_id: itemId,
      output_index: 0,
      content_index: 0,
      delta,
    });
  }
  events.push({
    type: "response.output_text.done",
    sequence_number: seq++,
    item_id: itemId,
    output_index: 0,
    content_index: 0,
    text: input.text,
  });
  events.push({
    type: "response.completed",
    sequence_number: seq++,
    response: {
      id: input.responseId,
      model: input.model ?? "gpt-6-luna",
      status: "completed",
      output: [
        {
          id: itemId,
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: input.text, annotations: [] }],
        },
      ],
      usage: {
        input_tokens: input.usage.input_tokens,
        output_tokens: input.usage.output_tokens,
        total_tokens:
          input.usage.total_tokens ?? input.usage.input_tokens + input.usage.output_tokens,
        ...(input.usage.input_tokens_details
          ? { input_tokens_details: input.usage.input_tokens_details }
          : {}),
        ...(input.usage.output_tokens_details
          ? { output_tokens_details: input.usage.output_tokens_details }
          : {}),
      },
    },
  });
  return events;
}

export function makeFunctionCallsSseEvents(input: {
  readonly responseId: string;
  readonly model?: string | undefined;
  readonly calls: ReadonlyArray<ScriptedOpenAIFunctionCall>;
  readonly commentary?: string | undefined;
  readonly usage: ScriptedOpenAIUsage;
}): ReadonlyArray<Record<string, unknown>> {
  const events: Array<Record<string, unknown>> = [];
  let seq = 1;
  events.push({
    type: "response.created",
    sequence_number: seq++,
    response: {
      id: input.responseId,
      model: input.model ?? "gpt-6-luna",
      status: "in_progress",
      output: [],
    },
  });
  const output: Array<Record<string, unknown>> = [];
  if (input.commentary !== undefined && input.commentary.length > 0) {
    const msgId = `msg_${input.responseId}_commentary`;
    events.push({
      type: "response.output_text.delta",
      sequence_number: seq++,
      item_id: msgId,
      output_index: 0,
      content_index: 0,
      delta: input.commentary,
    });
    events.push({
      type: "response.output_text.done",
      sequence_number: seq++,
      item_id: msgId,
      output_index: 0,
      content_index: 0,
      text: input.commentary,
    });
    output.push({
      id: msgId,
      type: "message",
      role: "assistant",
      status: "completed",
      phase: "commentary",
      content: [{ type: "output_text", text: input.commentary, annotations: [] }],
    });
  }
  for (let index = 0; index < input.calls.length; index += 1) {
    const call = input.calls[index]!;
    output.push({
      id: call.id ?? `fc_${input.responseId}_${index}`,
      type: "function_call",
      call_id: call.call_id,
      name: call.name,
      arguments: call.arguments,
      status: "completed",
    });
  }
  events.push({
    type: "response.completed",
    sequence_number: seq++,
    response: {
      id: input.responseId,
      model: input.model ?? "gpt-6-luna",
      status: "completed",
      output,
      usage: {
        input_tokens: input.usage.input_tokens,
        output_tokens: input.usage.output_tokens,
        total_tokens:
          input.usage.total_tokens ?? input.usage.input_tokens + input.usage.output_tokens,
        ...(input.usage.input_tokens_details
          ? { input_tokens_details: input.usage.input_tokens_details }
          : {}),
        ...(input.usage.output_tokens_details
          ? { output_tokens_details: input.usage.output_tokens_details }
          : {}),
      },
    },
  });
  return events;
}

export function makeRefusalSseEvents(input: {
  readonly responseId: string;
  readonly model?: string | undefined;
  readonly refusal: string;
  readonly usage: ScriptedOpenAIUsage;
}): ReadonlyArray<Record<string, unknown>> {
  const itemId = `msg_refusal_${input.responseId}`;
  return [
    {
      type: "response.created",
      sequence_number: 1,
      response: {
        id: input.responseId,
        model: input.model ?? "gpt-6-luna",
        status: "in_progress",
        output: [],
      },
    },
    {
      type: "response.refusal.delta",
      sequence_number: 2,
      item_id: itemId,
      output_index: 0,
      content_index: 0,
      delta: input.refusal,
    },
    {
      type: "response.refusal.done",
      sequence_number: 3,
      item_id: itemId,
      output_index: 0,
      content_index: 0,
      refusal: input.refusal,
    },
    {
      type: "response.completed",
      sequence_number: 4,
      response: {
        id: input.responseId,
        model: input.model ?? "gpt-6-luna",
        status: "completed",
        output: [
          {
            id: itemId,
            type: "message",
            role: "assistant",
            status: "completed",
            content: [{ type: "refusal", refusal: input.refusal }],
          },
        ],
        usage: {
          input_tokens: input.usage.input_tokens,
          output_tokens: input.usage.output_tokens,
          total_tokens:
            input.usage.total_tokens ?? input.usage.input_tokens + input.usage.output_tokens,
        },
      },
    },
  ];
}

function isScriptedHttpResponse(value: unknown): value is ScriptedOpenAIHttpResponse {
  return (
    typeof value === "object" &&
    value !== null &&
    "kind" in value &&
    typeof (value as { readonly kind?: unknown }).kind === "string"
  );
}

interface StreamGateState {
  readonly started: Deferred.Deferred<void>;
  readonly released: Deferred.Deferred<void>;
  readonly closed: Deferred.Deferred<void>;
}

const DEFAULT_GATE_ID = "__default__";

export const makeOpenAIResponsesFixture = Effect.fn("OpenAIResponsesFixture.make")(function* (
  script: OpenAIResponsesFixtureScript,
): Effect.fn.Return<OpenAIResponsesFixture, OpenAIResponsesFixtureError, Scope.Scope> {
  const ctx = yield* Effect.context<never>();
  const runSyncExit = Effect.runSyncExitWith(ctx);
  const runPromise = Effect.runPromiseWith(ctx);
  const requests: Array<RecordedOpenAIRequest> = [];
  const openSockets = new Set<NodeNet.Socket>();
  const gates = new Map<string, StreamGateState>();
  const closed = yield* Deferred.make<void>();
  let modelsIndex = 0;
  let inputTokensIndex = 0;
  let responsesIndex = 0;

  const getOrCreateGate = (gateId: string): StreamGateState => {
    const existing = gates.get(gateId);
    if (existing !== undefined) return existing;
    const created: StreamGateState = {
      started: Deferred.makeUnsafe<void>(),
      released: Deferred.makeUnsafe<void>(),
      closed: Deferred.makeUnsafe<void>(),
    };
    gates.set(gateId, created);
    return created;
  };

  const resolveModelsResponse = async (
    request: RecordedOpenAIRequest,
  ): Promise<ScriptedOpenAIHttpResponse> => {
    const spec = script.models;
    if (spec === undefined) {
      return {
        kind: "json",
        body: { object: "list", data: DEFAULT_MODELS },
      };
    }
    if (typeof spec === "function") {
      return await spec(request);
    }
    if (spec.length > 0 && isScriptedHttpResponse(spec[0])) {
      const steps = spec as ReadonlyArray<ScriptedOpenAIHttpResponse>;
      const step = steps[modelsIndex];
      modelsIndex += 1;
      if (step === undefined) {
        return {
          kind: "json",
          status: 500,
          body: { error: { code: "unexpected_script_step", message: "Unexpected GET /v1/models" } },
        };
      }
      return step;
    }
    return {
      kind: "json",
      body: { object: "list", data: spec },
    };
  };

  const resolveInputTokensResponse = async (
    request: RecordedOpenAIRequest,
  ): Promise<ScriptedOpenAIHttpResponse> => {
    const spec = script.inputTokens;
    if (spec === undefined) {
      return {
        kind: "json",
        body: { object: "response.input_tokens", input_tokens: 120 },
      };
    }
    if (typeof spec === "number") {
      return {
        kind: "json",
        body: { object: "response.input_tokens", input_tokens: spec },
      };
    }
    if (typeof spec === "function") {
      return await spec(request);
    }
    const step = spec[inputTokensIndex];
    inputTokensIndex += 1;
    if (step === undefined) {
      return {
        kind: "json",
        status: 500,
        body: {
          error: {
            code: "unexpected_script_step",
            message: "Unexpected POST /v1/responses/input_tokens",
          },
        },
      };
    }
    if (typeof step === "number") {
      return {
        kind: "json",
        body: { object: "response.input_tokens", input_tokens: step },
      };
    }
    return step;
  };

  const resolveGenerationResponse = async (
    request: RecordedOpenAIRequest,
  ): Promise<ScriptedOpenAIHttpResponse> => {
    const spec = script.responses;
    if (typeof spec === "function") {
      return await spec(request);
    }
    const step = spec[responsesIndex];
    responsesIndex += 1;
    if (step === undefined) {
      return {
        kind: "json",
        status: 500,
        body: {
          error: {
            code: "unexpected_script_step",
            message: `Unexpected POST /v1/responses step ${responsesIndex}`,
          },
        },
      };
    }
    return step;
  };

  const readRequestBody = (req: NodeHttp.IncomingMessage): Promise<string> =>
    new Promise((resolve, reject) => {
      const chunks: Array<Buffer> = [];
      req.on("data", (chunk: Buffer | string) => {
        chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
      });
      req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      req.on("error", reject);
    });

  const writeScriptedResponse = (
    req: NodeHttp.IncomingMessage,
    res: NodeHttp.ServerResponse,
    scripted: ScriptedOpenAIHttpResponse,
  ): void => {
    switch (scripted.kind) {
      case "json": {
        res.writeHead(scripted.status ?? 200, {
          "content-type": "application/json",
          ...scripted.headers,
        });
        res.end(JSON.stringify(scripted.body));
        return;
      }
      case "raw": {
        res.writeHead(scripted.status, scripted.headers ?? {});
        res.end(scripted.body);
        return;
      }
      case "redirect": {
        res.writeHead(scripted.status ?? 302, {
          location: scripted.location,
        });
        res.end();
        return;
      }
      case "sse": {
        res.writeHead(scripted.status ?? 200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        for (const event of scripted.events) {
          res.write(formatSseEvent(event));
        }
        res.end();
        return;
      }
      case "stalled_sse": {
        const gate = getOrCreateGate(scripted.gateId ?? DEFAULT_GATE_ID);
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        for (const event of scripted.initialEvents) {
          res.write(formatSseEvent(event));
        }
        res.flushHeaders();
        Deferred.doneUnsafe(gate.started, runSyncExit(Effect.void));

        let finished = false;
        const markClosed = () => {
          if (finished) return;
          finished = true;
          Deferred.doneUnsafe(gate.closed, runSyncExit(Effect.void));
        };
        req.on("close", markClosed);
        res.on("close", markClosed);

        void runPromise(Deferred.await(gate.released)).then(() => {
          if (finished || res.writableEnded || res.destroyed) return;
          if (scripted.destroyOnRelease) {
            res.destroy();
            markClosed();
            return;
          }
          for (const event of scripted.afterReleaseEvents ?? []) {
            res.write(formatSseEvent(event));
          }
          res.end();
          markClosed();
        });
        return;
      }
    }
  };

  const server = NodeHttp.createServer((req, res) => {
    void (async () => {
      try {
        const method = (req.method ?? "GET").toUpperCase();
        const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
        const path = parsed.pathname;
        const query = parsed.search;

        let parsedBody: unknown = null;
        if (method === "POST") {
          const raw = await readRequestBody(req);
          if (raw.length > 0) {
            try {
              parsedBody = JSON.parse(raw);
            } catch {
              res.writeHead(400, { "content-type": "application/json" });
              res.end(
                JSON.stringify({
                  error: { code: "invalid_json", message: "Request body was not valid JSON" },
                }),
              );
              return;
            }
          }
        }

        const recorded: RecordedOpenAIRequest = {
          index: requests.length,
          method,
          path,
          query,
          body: parsedBody,
        };
        // Never record headers or credentials.
        requests.push(recorded);

        if (method === "GET" && path === "/v1/models") {
          const scripted = await resolveModelsResponse(recorded);
          writeScriptedResponse(req, res, scripted);
          return;
        }
        if (method === "POST" && path === "/v1/responses/input_tokens") {
          const scripted = await resolveInputTokensResponse(recorded);
          writeScriptedResponse(req, res, scripted);
          return;
        }
        if (method === "POST" && path === "/v1/responses") {
          const scripted = await resolveGenerationResponse(recorded);
          writeScriptedResponse(req, res, scripted);
          return;
        }

        res.writeHead(404, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            error: {
              code: "unexpected_route",
              message: `Unexpected OpenAI fixture route: ${method} ${path}`,
            },
          }),
        );
      } catch (error) {
        if (!res.headersSent) {
          res.writeHead(500, { "content-type": "application/json" });
        }
        if (!res.writableEnded) {
          res.end(
            JSON.stringify({
              error: {
                code: "fixture_error",
                message: error instanceof Error ? error.message : String(error),
              },
            }),
          );
        }
      }
    })();
  });

  server.on("connection", (socket) => {
    openSockets.add(socket);
    socket.on("close", () => {
      openSockets.delete(socket);
    });
  });

  const port = yield* Effect.tryPromise({
    try: () =>
      new Promise<number>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
          server.removeListener("error", reject);
          const address = server.address();
          if (address === null || typeof address === "string") {
            reject(new Error("OpenAI loopback fixture did not bind an IPv4 port."));
            return;
          }
          resolve(address.port);
        });
      }),
    catch: (cause) =>
      new OpenAIResponsesFixtureError({
        detail: "Failed to bind loopback OpenAI responses fixture.",
        cause,
      }),
  });

  const origin = `http://127.0.0.1:${port}`;
  const baseURL = `${origin}/v1`;
  const allowedPaths = new Set(["/v1/models", "/v1/responses/input_tokens", "/v1/responses"]);

  const strictFetch: typeof globalThis.fetch = async (input, init) => {
    const rawUrl =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(rawUrl);
    if (parsed.origin !== origin || !allowedPaths.has(parsed.pathname)) {
      throw new OpenAIResponsesFixtureError({
        detail: `OpenAI fixture rejected unexpected destination: ${parsed.origin}${parsed.pathname}`,
      });
    }
    return globalThis.fetch(rawUrl, {
      ...init,
      redirect: "error",
    });
  };

  yield* Scope.addFinalizer(
    yield* Effect.scope,
    Effect.promise(async () => {
      for (const gate of gates.values()) {
        Deferred.doneUnsafe(gate.released, runSyncExit(Effect.void));
        Deferred.doneUnsafe(gate.closed, runSyncExit(Effect.void));
      }
      for (const socket of openSockets) {
        socket.destroy();
      }
      openSockets.clear();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      Deferred.doneUnsafe(closed, runSyncExit(Effect.void));
    }),
  );

  return {
    baseURL,
    transport: {
      baseURL,
      fetch: strictFetch,
      ...(script.timeoutMs !== undefined ? { timeoutMs: script.timeoutMs } : {}),
    },
    requests,
    release: (gateId = DEFAULT_GATE_ID) =>
      Deferred.succeed(getOrCreateGate(gateId).released, undefined).pipe(Effect.asVoid),
    awaitStreamStarted: (gateId = DEFAULT_GATE_ID) =>
      Deferred.await(getOrCreateGate(gateId).started),
    awaitStreamClosed: (gateId = DEFAULT_GATE_ID) => Deferred.await(getOrCreateGate(gateId).closed),
    closed,
  };
});
