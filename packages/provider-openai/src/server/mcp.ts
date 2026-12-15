import type { ProviderInstanceId, ThreadId } from "@egresscode/contracts";
import * as McpProviderSessions from "@egresscode/provider-core/server/McpProviderSessions";
import {
  MCP_TOOL_EXPOSURE_HEADER,
  type McpProviderSessionConfig,
} from "@egresscode/provider-core/server/mcpSession";
import { discardResponseBody, responsePayloads } from "@egresscode/shared/mcpResponsePayloads";
import type { FunctionTool } from "openai/resources/responses/responses";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type { OpenAIManagedFetch } from "./providerHost.ts";

export const OPENAI_MCP_PROTOCOL_VERSION = "2025-06-18" as const;
const MAX_TOOL_LIST_PAGES = 20;
const MAX_TOOL_RESULT_CHARS = 48_000;
export const DEFAULT_MCP_CONTROL_TIMEOUT_MS = 30_000;
const DEFAULT_MCP_CLOSE_TIMEOUT_MS = 5_000;

export const OpenAIMcpErrorCode = Schema.Literals([
  "session_unavailable",
  "credential_mismatch",
  "invalid_endpoint",
  "protocol_error",
  "transport_error",
  "tool_not_listed",
  "aborted",
]);
export type OpenAIMcpErrorCode = typeof OpenAIMcpErrorCode.Type;

export class OpenAIMcpError extends Schema.TaggedError<
  OpenAIMcpError,
  { readonly brand: unique symbol }
>()("OpenAIMcpError", {
  code: OpenAIMcpErrorCode,
  detail: Schema.String,
  uncertainOutcome: Schema.optional(Schema.Boolean),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }
}

export interface OpenAIMcpToolDefinition {
  readonly name: string;
  readonly description?: string | undefined;
  readonly inputSchema?: Record<string, unknown> | undefined;
  readonly annotations?: Readonly<Record<string, unknown>> | undefined;
}

export interface OpenAIMcpCallToolResult {
  readonly content: ReadonlyArray<unknown>;
  readonly structuredContent?: unknown;
  readonly isError?: boolean | undefined;
}

export function mcpCredentialsMatch(
  left: McpProviderSessionConfig | undefined,
  right: McpProviderSessionConfig,
): boolean {
  if (left === undefined) return false;
  if (
    left.environmentId !== right.environmentId ||
    left.threadId !== right.threadId ||
    left.providerInstanceId !== right.providerInstanceId ||
    left.providerSessionId !== right.providerSessionId ||
    left.endpoint !== right.endpoint ||
    left.authorizationHeader !== right.authorizationHeader ||
    left.browserToolsAvailable !== right.browserToolsAvailable ||
    (left.subagent ?? false) !== (right.subagent ?? false) ||
    (left.delegatedRole ?? undefined) !== (right.delegatedRole ?? undefined)
  ) {
    return false;
  }
  const leftCaps = left.capabilities;
  const rightCaps = right.capabilities;
  if ((leftCaps?.size ?? 0) !== (rightCaps?.size ?? 0)) return false;
  if (leftCaps !== undefined && rightCaps !== undefined) {
    for (const cap of leftCaps) {
      if (!rightCaps.has(cap)) return false;
    }
  }
  const leftMarketplaces = left.allowedMarketplaceIds;
  const rightMarketplaces = right.allowedMarketplaceIds;
  if (leftMarketplaces === undefined || rightMarketplaces === undefined) {
    if (leftMarketplaces !== rightMarketplaces) return false;
  } else {
    if (leftMarketplaces.length !== rightMarketplaces.length) return false;
    const sortedLeft = [...leftMarketplaces].sort();
    const sortedRight = [...rightMarketplaces].sort();
    for (let i = 0; i < sortedLeft.length; i += 1) {
      if (sortedLeft[i] !== sortedRight[i]) return false;
    }
  }
  return true;
}

export interface OpenAIMcpClientSession {
  readonly getCredential: () => Effect.Effect<McpProviderSessionConfig, OpenAIMcpError>;
  readonly ensureInitialized: () => Effect.Effect<
    {
      readonly credential: McpProviderSessionConfig;
      readonly tools: ReadonlyArray<OpenAIMcpToolDefinition>;
    },
    OpenAIMcpError
  >;
  readonly refreshTools: () => Effect.Effect<
    ReadonlyArray<OpenAIMcpToolDefinition>,
    OpenAIMcpError
  >;
  readonly getListedTools: () => ReadonlyArray<OpenAIMcpToolDefinition>;
  readonly callTool: (input: {
    readonly name: string;
    readonly arguments: Record<string, unknown>;
    readonly expectedProviderSessionId?: string | undefined;
    readonly expectedCredential?: McpProviderSessionConfig | undefined;
    readonly signal?: AbortSignal | undefined;
  }) => Effect.Effect<
    {
      readonly result: OpenAIMcpCallToolResult;
      readonly refreshedTools?: ReadonlyArray<OpenAIMcpToolDefinition> | undefined;
    },
    OpenAIMcpError
  >;
  readonly close: Effect.Effect<void>;
}

export interface OpenAIMcpClientOptions {
  readonly threadId: ThreadId;
  readonly instanceId: ProviderInstanceId;
  readonly fetchImpl?: typeof globalThis.fetch | undefined;
  readonly createManagedFetch?: (() => OpenAIManagedFetch) | undefined;
  /** Short timeout applied to control RPCs (`initialize`, `tools/list`). Defaults to 30s. */
  readonly timeoutMs?: number | undefined;
  /**
   * Optional timeout override for `tools/call`. When omitted, `tools/call` relies on the managed
   * long-timeout fetch (15m headers, no body timeout) and caller cancellation via AbortSignal.
   */
  readonly toolCallTimeoutMs?: number | undefined;
}

function isLoopbackMcpEndpoint(rawEndpoint: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawEndpoint);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
}

function validateIssuedCredential(
  credential: McpProviderSessionConfig | undefined,
  threadId: ThreadId,
  instanceId: ProviderInstanceId,
): Effect.Effect<McpProviderSessionConfig, OpenAIMcpError> {
  if (credential === undefined) {
    return Effect.fail(
      new OpenAIMcpError({
        code: "session_unavailable",
        detail: "No authenticated EC MCP session is active for this thread.",
      }),
    );
  }
  if (credential.threadId !== threadId || credential.providerInstanceId !== instanceId) {
    return Effect.fail(
      new OpenAIMcpError({
        code: "credential_mismatch",
        detail: "The active EC MCP credential does not match this thread and provider instance.",
      }),
    );
  }
  if (!isLoopbackMcpEndpoint(credential.endpoint)) {
    return Effect.fail(
      new OpenAIMcpError({
        code: "invalid_endpoint",
        detail: "Refused non-loopback EC MCP endpoint.",
      }),
    );
  }
  if (credential.authorizationHeader.trim().length === 0) {
    return Effect.fail(
      new OpenAIMcpError({
        code: "credential_mismatch",
        detail: "The issued EC MCP session has no authorization credential.",
      }),
    );
  }
  return Effect.succeed(credential);
}

function isJsonRpcResponseForId(
  payload: unknown,
  expectedId: number,
): payload is {
  readonly id?: unknown;
  readonly result?: unknown;
  readonly error?: { readonly code?: unknown; readonly message?: unknown } | undefined;
} {
  if (typeof payload !== "object" || payload === null) return false;
  return (payload as { readonly id?: unknown }).id === expectedId;
}

function normalizeMcpTool(raw: unknown): OpenAIMcpToolDefinition | null {
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.name !== "string" || record.name.trim().length === 0) return null;
  const inputSchema =
    typeof record.inputSchema === "object" &&
    record.inputSchema !== null &&
    !Array.isArray(record.inputSchema)
      ? (record.inputSchema as Record<string, unknown>)
      : undefined;
  const annotations =
    typeof record.annotations === "object" &&
    record.annotations !== null &&
    !Array.isArray(record.annotations)
      ? (record.annotations as Readonly<Record<string, unknown>>)
      : undefined;
  return {
    name: record.name,
    ...(typeof record.description === "string" ? { description: record.description } : {}),
    ...(inputSchema !== undefined ? { inputSchema } : {}),
    ...(annotations !== undefined ? { annotations } : {}),
  };
}

function sanitizeJsonSchemaObject(
  inputSchema: Record<string, unknown> | undefined,
): Record<string, unknown> {
  if (!inputSchema) {
    return { type: "object", properties: {}, additionalProperties: true };
  }
  const clone: Record<string, unknown> = { ...inputSchema };
  if (clone.type !== "object") {
    clone.type = "object";
  }
  if (
    typeof clone.properties !== "object" ||
    clone.properties === null ||
    Array.isArray(clone.properties)
  ) {
    clone.properties = {};
  }
  return clone;
}

export function mcpToolToOpenAIFunctionTool(tool: OpenAIMcpToolDefinition): FunctionTool {
  return {
    type: "function",
    name: tool.name,
    description: tool.description ?? null,
    parameters: sanitizeJsonSchemaObject(tool.inputSchema),
    strict: false,
  };
}

function redactSecretFragments(text: string, secretHeader: string | undefined): string {
  let sanitized = text;
  if (secretHeader && secretHeader.trim().length > 0) {
    sanitized = sanitized.split(secretHeader).join("[REDACTED]");
    const bareToken = secretHeader.replace(/^Bearer\s+/i, "").trim();
    if (bareToken.length >= 8) {
      sanitized = sanitized.split(bareToken).join("[REDACTED]");
    }
  }
  sanitized = sanitized.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [REDACTED]");
  sanitized = sanitized.replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, "[REDACTED_API_KEY]");
  return sanitized;
}

export function formatMcpToolResultForOpenAI(
  result: OpenAIMcpCallToolResult,
  options?: { readonly secretHeader?: string | undefined; readonly maxChars?: number | undefined },
): string {
  const maxChars = options?.maxChars ?? MAX_TOOL_RESULT_CHARS;
  const parts: Array<string> = [];
  for (const item of result.content) {
    if (typeof item === "string") {
      parts.push(item);
      continue;
    }
    if (typeof item === "object" && item !== null) {
      const record = item as Record<string, unknown>;
      if (record.type === "text" && typeof record.text === "string") {
        parts.push(record.text);
        continue;
      }
      if (record.type === "resource" && typeof record.resource === "object" && record.resource) {
        const res = record.resource as Record<string, unknown>;
        if (typeof res.text === "string") {
          parts.push(res.text);
          continue;
        }
      }
      try {
        parts.push(JSON.stringify(item));
      } catch {
        parts.push("[unserializable tool content]");
      }
    }
  }

  let output = parts.join("\n");
  if (output.length === 0 && result.structuredContent !== undefined) {
    try {
      output = JSON.stringify(result.structuredContent);
    } catch {
      output = "[unserializable structured tool output]";
    }
  }
  if (output.length === 0) {
    output = result.isError ? "Tool returned an error without details." : "OK";
  }

  const redacted = redactSecretFragments(output, options?.secretHeader);
  if (redacted.length <= maxChars) {
    return redacted;
  }
  return `${redacted.slice(0, maxChars)}\n...[output truncated]`;
}

export const makeOpenAIMcpClient = Effect.fn("OpenAIMcp.makeClient")(function* (
  options: OpenAIMcpClientOptions,
): Effect.fn.Return<OpenAIMcpClientSession, never, McpProviderSessions.McpProviderSessions> {
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const controlTimeoutMs = options.timeoutMs ?? DEFAULT_MCP_CONTROL_TIMEOUT_MS;
  const closeTimeoutMs = Math.min(controlTimeoutMs, DEFAULT_MCP_CLOSE_TIMEOUT_MS);
  const toolCallTimeoutMs = options.toolCallTimeoutMs;

  let managedFetch: OpenAIManagedFetch | undefined;
  const getFetchFn = (): ((
    input: string | URL | Request,
    init?: RequestInit,
  ) => Promise<Response>) => {
    if (options.fetchImpl !== undefined) {
      return options.fetchImpl;
    }
    if (options.createManagedFetch !== undefined) {
      managedFetch ??= options.createManagedFetch();
      return managedFetch.fetch;
    }
    return globalThis.fetch;
  };

  let nextRequestId = 1;
  let activeCredential: McpProviderSessionConfig | undefined;
  let mcpSessionId: string | undefined;
  let initialized = false;
  let listedTools: ReadonlyArray<OpenAIMcpToolDefinition> = [];

  const readValidatedCredential = (): Effect.Effect<McpProviderSessionConfig, OpenAIMcpError> =>
    mcpSessions
      .read(options.threadId)
      .pipe(
        Effect.flatMap((credential) =>
          validateIssuedCredential(credential, options.threadId, options.instanceId),
        ),
      );

  const buildHeaders = (credential: McpProviderSessionConfig): Record<string, string> => ({
    accept: "application/json, text/event-stream",
    authorization: credential.authorizationHeader,
    "content-type": "application/json",
    "mcp-protocol-version": OPENAI_MCP_PROTOCOL_VERSION,
    [MCP_TOOL_EXPOSURE_HEADER]: "deferred",
    ...(mcpSessionId !== undefined ? { "mcp-session-id": mcpSessionId } : {}),
  });

  const postJsonRpc = Effect.fn("OpenAIMcp.postJsonRpc")(function* (
    credential: McpProviderSessionConfig,
    method: string,
    params: Record<string, unknown>,
    requestOptions?: {
      readonly signal?: AbortSignal | undefined;
    },
  ): Effect.fn.Return<unknown, OpenAIMcpError> {
    const id = nextRequestId++;
    const isToolCall = method === "tools/call";
    const effectiveTimeoutMs = isToolCall ? toolCallTimeoutMs : controlTimeoutMs;
    // @effect-diagnostics-next-line globalJsonInEffect:off -- JSON-RPC request body is a small structured envelope.
    const body = JSON.stringify({ jsonrpc: "2.0", id, method, params });

    const executeRequest = Effect.gen(function* () {
      const fetchFn = getFetchFn();
      const response = yield* Effect.tryPromise({
        try: (effectSignal) => {
          const signal =
            requestOptions?.signal === undefined
              ? effectSignal
              : AbortSignal.any([effectSignal, requestOptions.signal]);
          return fetchFn(credential.endpoint, {
            method: "POST",
            headers: buildHeaders(credential),
            body,
            signal,
          });
        },
        catch: (cause) =>
          new OpenAIMcpError({
            code:
              cause instanceof Error && cause.name === "AbortError" ? "aborted" : "transport_error",
            detail: `EC MCP ${method} request failed.`,
            ...(isToolCall ? { uncertainOutcome: true } : {}),
            cause,
          }),
      });

      const responseSessionId = response.headers.get("mcp-session-id");
      if (responseSessionId && responseSessionId.trim().length > 0) {
        mcpSessionId = responseSessionId.trim();
      }

      if (!response.ok) {
        yield* discardResponseBody(response);
        const isAuthFailure = response.status === 401 || response.status === 403;
        const isServerOrUnknownFailure = response.status >= 500 || response.status === 408;
        return yield* new OpenAIMcpError({
          code: isAuthFailure ? "credential_mismatch" : "protocol_error",
          detail: `EC MCP ${method} returned HTTP ${response.status}.`,
          ...(isToolCall && isServerOrUnknownFailure ? { uncertainOutcome: true } : {}),
        });
      }

      if (requestOptions?.signal?.aborted) {
        yield* discardResponseBody(response);
        return yield* new OpenAIMcpError({
          code: "aborted",
          detail: `EC MCP ${method} request aborted before reading response stream.`,
          ...(isToolCall ? { uncertainOutcome: true } : {}),
        });
      }

      const collectPayloads = Stream.runCollect(
        responsePayloads(response, (cause) => {
          const wasAborted =
            (cause instanceof Error && cause.name === "AbortError") ||
            requestOptions?.signal?.aborted === true;
          return new OpenAIMcpError({
            code: wasAborted ? "aborted" : isToolCall ? "transport_error" : "protocol_error",
            detail: wasAborted
              ? `EC MCP ${method} request aborted while reading response stream.`
              : `EC MCP ${method} returned an unreadable payload.`,
            ...(isToolCall ? { uncertainOutcome: true } : {}),
            cause,
          });
        }),
      );

      const payloads =
        requestOptions?.signal === undefined
          ? yield* collectPayloads
          : yield* Effect.raceFirst(
              collectPayloads,
              Effect.callback<never, OpenAIMcpError>((resume) => {
                const sig = requestOptions.signal!;
                const onAbort = () => {
                  resume(
                    Effect.fail(
                      new OpenAIMcpError({
                        code: "aborted",
                        detail: `EC MCP ${method} request aborted while reading response stream.`,
                        ...(isToolCall ? { uncertainOutcome: true } : {}),
                      }),
                    ),
                  );
                };
                if (sig.aborted) {
                  onAbort();
                  return undefined;
                }
                sig.addEventListener("abort", onAbort, { once: true });
                return Effect.sync(() => {
                  sig.removeEventListener("abort", onAbort);
                });
              }),
            );

      for (const payload of payloads) {
        if (!isJsonRpcResponseForId(payload, id)) continue;
        if (payload.error !== undefined) {
          const message =
            typeof payload.error.message === "string" && payload.error.message.trim().length > 0
              ? redactSecretFragments(payload.error.message.trim(), credential.authorizationHeader)
              : `EC MCP ${method} returned an error.`;
          return yield* new OpenAIMcpError({
            code: "protocol_error",
            detail: message,
          });
        }
        return payload.result;
      }

      return yield* new OpenAIMcpError({
        code: "protocol_error",
        detail: `EC MCP ${method} did not return a matching JSON-RPC response.`,
        ...(isToolCall ? { uncertainOutcome: true } : {}),
      });
    });

    if (effectiveTimeoutMs === undefined) {
      return yield* executeRequest;
    }

    return yield* executeRequest.pipe(
      Effect.timeoutOrElse({
        duration: Duration.millis(effectiveTimeoutMs),
        orElse: () =>
          Effect.fail(
            new OpenAIMcpError({
              code: "aborted",
              detail: `EC MCP ${method} request timed out.`,
              ...(isToolCall ? { uncertainOutcome: true } : {}),
            }),
          ),
      }),
    );
  });

  const postNotification = (
    credential: McpProviderSessionConfig,
    method: string,
    params: Record<string, unknown>,
  ): Effect.Effect<void> =>
    Effect.tryPromise({
      try: async (signal) => {
        // @effect-diagnostics-next-line globalJsonInEffect:off -- JSON-RPC notification payload is a small structured envelope.
        const body = JSON.stringify({ jsonrpc: "2.0", method, params });
        const response = await getFetchFn()(credential.endpoint, {
          method: "POST",
          headers: buildHeaders(credential),
          body,
          signal,
        });
        await response.body?.cancel().catch(() => undefined);
      },
      catch: () => undefined,
    }).pipe(Effect.timeoutOption(Duration.millis(closeTimeoutMs)), Effect.ignore);

  const closeCurrentRemoteSession = Effect.gen(function* () {
    const credential = activeCredential;
    const sessionId = mcpSessionId;
    activeCredential = undefined;
    mcpSessionId = undefined;
    initialized = false;
    listedTools = [];
    if (!credential || !sessionId) return;
    yield* Effect.tryPromise({
      try: async (signal) => {
        const response = await getFetchFn()(credential.endpoint, {
          method: "DELETE",
          headers: {
            authorization: credential.authorizationHeader,
            "mcp-protocol-version": OPENAI_MCP_PROTOCOL_VERSION,
            "mcp-session-id": sessionId,
          },
          signal,
        });
        await response.body?.cancel().catch(() => undefined);
      },
      catch: () => undefined,
    }).pipe(Effect.timeoutOption(Duration.millis(closeTimeoutMs)), Effect.ignore);
  });

  const closeClient = closeCurrentRemoteSession.pipe(
    Effect.ensuring(
      Effect.suspend(() => {
        const current = managedFetch;
        managedFetch = undefined;
        return current === undefined
          ? Effect.void
          : Effect.promise(() => current.close().catch(() => undefined));
      }),
    ),
  );

  const fetchAllTools = Effect.fn("OpenAIMcp.fetchAllTools")(function* (
    credential: McpProviderSessionConfig,
  ): Effect.fn.Return<ReadonlyArray<OpenAIMcpToolDefinition>, OpenAIMcpError> {
    const collected: Array<OpenAIMcpToolDefinition> = [];
    const seenNames = new Set<string>();
    let cursor: string | undefined;

    for (let page = 0; page < MAX_TOOL_LIST_PAGES; page += 1) {
      const result = yield* postJsonRpc(
        credential,
        "tools/list",
        cursor === undefined ? {} : { cursor },
      );
      const record =
        typeof result === "object" && result !== null
          ? (result as { readonly tools?: unknown; readonly nextCursor?: unknown })
          : undefined;
      const rawTools = Array.isArray(record?.tools) ? record.tools : [];
      for (const rawTool of rawTools) {
        const normalized = normalizeMcpTool(rawTool);
        if (normalized && !seenNames.has(normalized.name)) {
          seenNames.add(normalized.name);
          collected.push(normalized);
        }
      }
      const nextCursor =
        typeof record?.nextCursor === "string" && record.nextCursor.length > 0
          ? record.nextCursor
          : undefined;
      if (nextCursor === undefined || nextCursor === cursor) {
        break;
      }
      cursor = nextCursor;
    }

    listedTools = collected;
    return collected;
  });

  const initializeForCredential = Effect.fn("OpenAIMcp.initializeForCredential")(function* (
    credential: McpProviderSessionConfig,
  ): Effect.fn.Return<ReadonlyArray<OpenAIMcpToolDefinition>, OpenAIMcpError> {
    if (initialized && !mcpCredentialsMatch(activeCredential, credential)) {
      yield* closeCurrentRemoteSession;
    }
    if (!initialized) {
      activeCredential = credential;
      mcpSessionId = undefined;
      yield* postJsonRpc(credential, "initialize", {
        protocolVersion: OPENAI_MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "ec-openai-responses", version: "1.0.0" },
      }).pipe(
        Effect.tapError(() =>
          Effect.sync(() => {
            activeCredential = undefined;
            mcpSessionId = undefined;
            initialized = false;
            listedTools = [];
          }),
        ),
      );
      yield* postNotification(credential, "notifications/initialized", {});
      initialized = true;
    }
    return yield* fetchAllTools(credential);
  });

  return {
    getCredential: readValidatedCredential,
    ensureInitialized: Effect.fn("OpenAIMcp.ensureInitialized")(function* () {
      const credential = yield* readValidatedCredential();
      const tools = yield* initializeForCredential(credential);
      return { credential, tools };
    }),
    refreshTools: Effect.fn("OpenAIMcp.refreshTools")(function* () {
      const credential = yield* readValidatedCredential();
      return yield* initializeForCredential(credential);
    }),
    getListedTools: () => listedTools,
    callTool: Effect.fn("OpenAIMcp.callTool")(function* ({
      name,
      arguments: args,
      expectedProviderSessionId,
      expectedCredential,
      signal,
    }: {
      readonly name: string;
      readonly arguments: Record<string, unknown>;
      readonly expectedProviderSessionId?: string | undefined;
      readonly expectedCredential?: McpProviderSessionConfig | undefined;
      readonly signal?: AbortSignal | undefined;
    }) {
      const credential = yield* readValidatedCredential();
      if (
        (expectedProviderSessionId !== undefined &&
          credential.providerSessionId !== expectedProviderSessionId) ||
        (expectedCredential !== undefined && !mcpCredentialsMatch(expectedCredential, credential))
      ) {
        return yield* new OpenAIMcpError({
          code: "credential_mismatch",
          detail: "EC MCP credential rotated after approval; refusing stale tool call.",
        });
      }
      if (!initialized || !mcpCredentialsMatch(activeCredential, credential)) {
        yield* initializeForCredential(credential);
      }
      // Hide-only is insufficient; refuse any call not present in the active authorized catalog.
      if (!listedTools.some((tool) => tool.name === name)) {
        return yield* new OpenAIMcpError({
          code: "tool_not_listed",
          detail: `Tool "${name}" is not present in the current authorized EC MCP catalog.`,
        });
      }

      const rawResult = yield* postJsonRpc(
        credential,
        "tools/call",
        {
          name,
          arguments: args,
        },
        { signal },
      );
      const record =
        typeof rawResult === "object" && rawResult !== null
          ? (rawResult as Record<string, unknown>)
          : {};
      const result: OpenAIMcpCallToolResult = {
        content: Array.isArray(record.content) ? record.content : [],
        ...(record.structuredContent !== undefined
          ? { structuredContent: record.structuredContent }
          : {}),
        ...(record.isError === true ? { isError: true } : {}),
      };

      // Re-list after tool_search so newly loaded deferred tools enter the active catalog.
      if (name === "tool_search" && result.isError !== true) {
        const refreshedTools = yield* fetchAllTools(credential);
        return { result, refreshedTools };
      }
      return { result };
    }),
    close: closeClient,
  };
});
