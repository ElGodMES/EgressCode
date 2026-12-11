import {
  type EnvironmentId,
  OrchestratorMcpFailure,
  type PeerLinkError,
  type ProviderInteractionMode,
  type OrchestrationV2LinkedSender,
  type RuntimeMode,
} from "@egresscode/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as PeerLinks from "./PeerLinks.ts";

/** The only MCP protocol version a Egress Code `/mcp` registers. */
const PROTOCOL_VERSION = "2025-06-18";

/** A title can be any length; the header carrying it stays well under HTTP header limits. */
const SENDER_TITLE_MAX_LENGTH = 200;

/** The limits a call carries to the peer: the calling agent's modes here. */
export interface PeerCallLimits {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
}

/**
 * Calls a linked environment's EC MCP tools as this environment's outside
 * agent. Each call carries the calling agent's limits in `EC-Mode-Limit`, so
 * the peer enforces the narrower of those and the link's own access.
 */
export class PeerMcpClient extends Context.Service<
  PeerMcpClient,
  {
    /** Calls `tool` on the peer and decodes its structured result with `success`. */
    readonly call: <S extends Schema.Decoder<unknown>>(input: {
      readonly environmentId: EnvironmentId;
      readonly tool: string;
      readonly arguments: Record<string, unknown>;
      readonly limits: PeerCallLimits;
      /** The thread here the call is made for, sent as `EC-Sender-Thread`. */
      readonly sender?: OrchestrationV2LinkedSender;
      readonly success: S;
    }) => Effect.Effect<S["Type"], OrchestratorMcpFailure>;
  }
>()("ec/peer/PeerMcpClient") {}

// Keep refusal provenance internal without changing the public failure schema.
const toolRefusalProvenance = new WeakMap<OrchestratorMcpFailure, "confirmed" | "ambiguous">();
export const getToolRefusalProvenance = (error: OrchestratorMcpFailure) =>
  toolRefusalProvenance.get(error);

const McpObject = Schema.Record(Schema.String, Schema.Unknown);
const optionalToolResultFields = {
  structuredContent: Schema.optional(McpObject),
  _meta: Schema.optional(McpObject),
};

const ToolCallResponse = Schema.Struct({
  jsonrpc: Schema.optional(Schema.Unknown),
  id: Schema.optional(Schema.Unknown),
  result: Schema.optional(
    Schema.Union([
      Schema.Struct({
        content: Schema.Array(McpSchema.ContentBlock),
        ...optionalToolResultFields,
        isError: Schema.optional(Schema.Literal(false)),
      }),
      // Legacy errors may still be displayed. Definitive refusals are decoded separately.
      Schema.Struct({
        content: Schema.Array(
          Schema.Struct({ type: Schema.String, text: Schema.optional(Schema.String) }),
        ),
        isError: Schema.Literal(true),
      }),
    ]),
  ),
  error: Schema.optional(Schema.Struct({ code: Schema.Number, message: Schema.String })),
});
const decodeToolCallResponse = Schema.decodeUnknownEffect(Schema.fromJsonString(ToolCallResponse));
const decodeConfirmedRefusal = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      jsonrpc: Schema.Literal("2.0"),
      id: Schema.Number,
      result: Schema.Struct({
        content: Schema.Tuple([McpSchema.TextContent]),
        ...optionalToolResultFields,
        isError: Schema.Literal(true),
      }),
    }),
  ),
);
const decodeFailure = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ code: OrchestratorMcpFailure.fields.code, message: Schema.String }),
  ),
);

/** A peer link problem, as the agent that asked hears it. */
const fromLinkError = (error: PeerLinkError) =>
  new OrchestratorMcpFailure({
    code:
      error.reason === "unknown_link"
        ? "invalid_request"
        : error.reason === "expired" || error.reason === "incompatible"
          ? "capability_denied"
          : "orchestration_error",
    message: error.message,
  });

/** Not final, so a task already running there resumes once the beta is on there again. */
const linkedEnvironmentsOffThere = new OrchestratorMcpFailure({
  code: "orchestration_error",
  message:
    "The linked environment has Linked environments turned off. Turn it on in its Settings → System & iPhone → Advanced → Sharing → Linked environments.",
});

const stoppedAnswering = new OrchestratorMcpFailure({
  code: "orchestration_error",
  message: "The linked environment stopped answering.",
});

/** The body of an MCP response: JSON, or a single server-sent event carrying JSON. */
const responseJson = (contentType: string | undefined, text: string) =>
  contentType?.includes("text/event-stream") === true
    ? text
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice("data:".length).trim())
        .join("")
    : text;

const unexpectedResponse = () =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: "The linked environment answered in an unexpected shape.",
  });

// Only a complete frame can prove an outcome. Permissive decoding still supplies useful errors.
const confirmedResponseJson = (contentType: string | undefined, text: string) => {
  const mediaType = contentType?.split(";", 1)[0]?.trim().toLowerCase();
  if (mediaType === "application/json") return text;
  if (mediaType !== "text/event-stream") return undefined;
  const frames = text.replaceAll(/\r\n?/g, "\n").split("\n\n");
  const tail = frames.pop();
  if (tail?.split("\n").some((line) => line !== "" && !line.startsWith(":"))) {
    return undefined;
  }
  let message: string | undefined;
  for (const frame of frames) {
    let event = "";
    const data: string[] = [];
    for (const line of frame.split("\n")) {
      const colon = line.indexOf(":");
      const field = colon === -1 ? line : line.slice(0, colon);
      const value = colon === -1 ? "" : line.slice(colon + 1).replace(/^ /, "");
      if (field === "event") event = value;
      if (field === "data") data.push(value);
    }
    if (data.length === 0) continue;
    if (message !== undefined || (event !== "" && event !== "message")) return undefined;
    message = data.join("\n");
  }
  return message;
};

const make = Effect.gen(function* () {
  const links = yield* PeerLinks.PeerLinks;
  const httpClient = yield* HttpClient.HttpClient;
  // One MCP session per peer and address, reused across calls. The peer keeps
  // sessions in memory, so a restart there answers 404 and we start a new one.
  const sessions = yield* Ref.make<ReadonlyMap<string, string>>(new Map());
  const lastToolCallId = yield* Ref.make(0);

  const post = (url: string, token: string, body: unknown, headers: Record<string, string>) =>
    httpClient
      .execute(
        HttpClientRequest.post(`${url}/mcp`).pipe(
          HttpClientRequest.setHeaders({
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${token}`,
            ...headers,
          }),
          HttpClientRequest.setBody(HttpBody.text(JSON.stringify(body), "application/json")),
        ),
      )
      .pipe(
        // Credentials and tool arguments belong only to the resolved peer origin.
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
        Effect.filterOrFail(
          (response) =>
            (response.status < 300 || response.status >= 400) &&
            !Option.exists(HttpClientResponse.toWeb(response), (web) => web.redirected),
          unexpectedResponse,
        ),
      );

  const openSession = Effect.fn("PeerMcpClient.openSession")(
    function* (url: string, token: string, limitHeader: Record<string, string>) {
      const initialized = yield* post(
        url,
        token,
        {
          jsonrpc: "2.0",
          id: 0,
          method: "initialize",
          params: {
            protocolVersion: PROTOCOL_VERSION,
            capabilities: {},
            clientInfo: { name: "eccode-peer", version: "1" },
          },
        },
        limitHeader,
      );
      const sessionId = initialized.headers["mcp-session-id"];
      if (initialized.status === 403) return yield* linkedEnvironmentsOffThere;
      if (initialized.status !== 200 || sessionId === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: initialized.status === 401 ? "capability_denied" : "orchestration_error",
          message:
            initialized.status === 401
              ? "The linked environment no longer accepts this link. It may have been revoked there; link it again."
              : `The linked environment refused to start an MCP session (HTTP ${initialized.status}).`,
        });
      }
      yield* post(
        url,
        token,
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { ...limitHeader, "mcp-session-id": sessionId, "mcp-protocol-version": PROTOCOL_VERSION },
      );
      return sessionId;
    },
    // Only the handshake is bounded: a forwarded tool call may wait for minutes.
    (effect, url) => Effect.timeout(effect, PeerLinks.probeTimeout(url)),
  );

  const call: PeerMcpClient["Service"]["call"] = Effect.fn("PeerMcpClient.call")(
    function* (input) {
      const resolved = yield* links
        .resolve(input.environmentId)
        .pipe(Effect.mapError(fromLinkError));
      const limitHeader = {
        [McpInvocationContext.MODE_LIMIT_HEADER]: `${input.limits.runtimeMode}/${input.limits.interactionMode}`,
      };
      const senderHeader =
        input.sender === undefined
          ? {}
          : {
              [McpInvocationContext.SENDER_THREAD_HEADER]: [
                input.sender.environmentId,
                input.sender.threadId,
                // Whole code points, so a cut never leaves half an emoji for encodeURIComponent.
                Array.from(input.sender.title).slice(0, SENDER_TITLE_MAX_LENGTH).join(""),
              ]
                // encodeURIComponent throws on an unpaired surrogate, which a title can hold.
                .map((part) => encodeURIComponent(part.toWellFormed()))
                .join("/"),
            };
      const sessionKey = `${input.environmentId} ${resolved.url}`;
      const callOnce = Effect.fn("PeerMcpClient.callOnce")(function* (sessionId: string) {
        const requestId = yield* Ref.updateAndGet(lastToolCallId, (id) => id + 1);
        const response = yield* post(
          resolved.url,
          resolved.token,
          {
            jsonrpc: "2.0",
            id: requestId,
            method: "tools/call",
            params: { name: input.tool, arguments: input.arguments },
          },
          {
            ...limitHeader,
            ...senderHeader,
            "mcp-session-id": sessionId,
            "mcp-protocol-version": PROTOCOL_VERSION,
          },
        );
        return { requestId, response };
      });
      const existing = (yield* Ref.get(sessions)).get(sessionKey);
      const sessionId = existing ?? (yield* openSession(resolved.url, resolved.token, limitHeader));
      // The initialized session outlives a tool request, including a long wait or cancellation.
      if (existing === undefined) {
        yield* Ref.update(sessions, (current) => new Map(current).set(sessionKey, sessionId));
      }
      let reply = yield* callOnce(sessionId);
      const renewedSession = reply.response.status === 404;
      if (renewedSession) {
        const renewed = yield* openSession(resolved.url, resolved.token, limitHeader);
        yield* Ref.update(sessions, (current) => new Map(current).set(sessionKey, renewed));
        reply = yield* callOnce(renewed);
      }
      const { requestId, response } = reply;
      if (response.status === 401) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message:
            "The linked environment no longer accepts this link. It may have been revoked there; link it again.",
        });
      }
      if (response.status === 403) return yield* linkedEnvironmentsOffThere;
      if (response.status !== 200) {
        return yield* new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: `The linked environment answered HTTP ${response.status}.`,
        });
      }
      const contentType = response.headers["content-type"];
      const raw = yield* response.text;
      const supportedJson = confirmedResponseJson(contentType, raw);
      const json = supportedJson ?? responseJson(contentType, raw);
      const body = yield* decodeToolCallResponse(json).pipe(Effect.mapError(unexpectedResponse));
      if (body.error !== undefined) {
        return Result.fail(
          new OrchestratorMcpFailure({ code: "invalid_request", message: body.error.message }),
        );
      }
      if (body.result === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "The linked environment returned no result.",
        });
      }
      if (body.result.isError === true) {
        const text = body.result.content.map((part) => part.text ?? "").join("");
        // A refusal keeps the peer's own code, so the agent sees why it was refused.
        const refused = decodeFailure(text);
        if (Option.isNone(refused)) {
          return Result.fail(
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: text || "The linked environment refused the call.",
            }),
          );
        }
        const failure = new OrchestratorMcpFailure(refused.value);
        const webResponse = HttpClientResponse.toWeb(response);
        const refusalReply = decodeConfirmedRefusal(supportedJson);
        // A refusal after renewal says nothing about whether the first request reached the tool.
        const confirmed =
          !renewedSession &&
          Option.isSome(webResponse) &&
          failure.message.trim() !== "" &&
          Option.isSome(refusalReply) &&
          refusalReply.value.id === requestId;
        toolRefusalProvenance.set(failure, confirmed ? "confirmed" : "ambiguous");
        return Result.fail(failure);
      }
      if (supportedJson === undefined || body.jsonrpc !== "2.0" || body.id !== requestId) {
        return yield* unexpectedResponse();
      }
      const text = body.result.content
        .map((part) => (part.type === "text" ? part.text : ""))
        .join("");
      const success = Schema.fromJsonString(input.success);
      return yield* Schema.decodeEffect(success)(text).pipe(
        Effect.map(Result.succeed),
        Effect.mapError(
          () =>
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message:
                "The linked environment's answer did not match this version. Update both environments.",
            }),
        ),
      );
    },
    (effect, input) =>
      effect.pipe(
        Effect.tapError((error) =>
          links.recordOutcome(input.environmentId, { error: error.message }),
        ),
        // A refusal is still an answer: the link works, so only this call fails.
        Effect.tap(() => links.recordOutcome(input.environmentId, { error: null })),
        // Recorded above with the transport's own message; the agent hears it plainly.
        Effect.catchTags({
          HttpClientError: () => Effect.fail(stoppedAnswering),
          TimeoutError: () => Effect.fail(stoppedAnswering),
        }),
        Effect.flatMap(Effect.fromResult),
      ),
  );

  return PeerMcpClient.of({ call });
});

export const layer = Layer.effect(PeerMcpClient, make);
