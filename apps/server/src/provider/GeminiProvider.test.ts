// @effect-diagnostics nodeBuiltinImport:off -- Loopback HTTP server for offline MCP tool test.
import * as NodeHttp from "node:http";

import {
  CheckpointId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  MessageId,
  NodeId,
  PositiveInt,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type ServerProvider,
  type ServerSettings,
} from "@egresscode/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as McpProviderSessions from "@egresscode/provider-core/server/McpProviderSessions";
import type * as ProviderAdapter from "@egresscode/provider-core/server/ProviderAdapter";
import {
  OpenAIAccounting,
  OpenAIProviderHost,
  type OpenAIThreadAuthority,
} from "@egresscode/provider-openai/server";
import * as TestProviderHost from "@egresscode/provider-testing/TestProviderHost";
import { it as effectIt } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { describe, expect } from "vite-plus/test";

import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as GeminiAccountingServer from "../usage/GeminiAccounting.ts";
import * as OpenAIAccountingServer from "../usage/OpenAIAccounting.ts";
import { GeminiDriver } from "./Drivers/GeminiDriver.ts";
import { authorizeGeminiToolExecution, buildAuthorizedGeminiTools } from "./GeminiToolPolicy.ts";
import {
  buildVertexCountTokensUrl,
  buildVertexExpressCountTokensUrl,
  buildVertexExpressStreamGenerateContentUrl,
  buildVertexStreamGenerateContentUrl,
  GEMINI_DRIVER_KIND,
  GeminiTestTransport,
  redactGeminiSecrets,
  type GeminiTestTransportService,
} from "./GeminiVertexClient.ts";
import * as OpenAICommandHostLive from "./OpenAICommandHostLive.ts";
import { deriveProviderInstanceConfigMap } from "./ProviderInstanceRegistryHydration.ts";

const makeSseStream = (
  chunks: ReadonlyArray<Record<string, unknown>>,
  options?: {
    readonly holdOpenUntilAbort?: AbortSignal | undefined;
    readonly onStarted?: () => void;
  },
): ReadableStream<Uint8Array> => {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      options?.onStarted?.();
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
      }
      if (options?.holdOpenUntilAbort) {
        const signal = options.holdOpenUntilAbort;
        if (signal.aborted) {
          controller.error(new DOMException("Aborted", "AbortError"));
          return;
        }
        signal.addEventListener(
          "abort",
          () => {
            controller.error(new DOMException("Aborted", "AbortError"));
          },
          { once: true },
        );
        return;
      }
      controller.close();
    },
  });
};

const makeSettingsLayer = (initial: ServerSettings) =>
  Layer.effect(
    ServerSettingsService,
    Effect.gen(function* () {
      const ref = yield* Ref.make(initial);
      const sem = yield* Semaphore.make(1);
      const changes = yield* PubSub.unbounded<ServerSettings>();
      const service: ServerSettingsService["Service"] = {
        managedPolicy: undefined,
        start: Effect.void,
        ready: Effect.void,
        getSettings: Ref.get(ref),
        updateSettings: (patch) =>
          sem.withPermits(1)(
            Ref.updateAndGet(ref, (current) => ({
              ...current,
              ...(patch.geminiApiBudget
                ? { geminiApiBudget: { ...current.geminiApiBudget, ...patch.geminiApiBudget } }
                : {}),
              ...(patch.openaiApiBudget
                ? { openaiApiBudget: { ...current.openaiApiBudget, ...patch.openaiApiBudget } }
                : {}),
            })).pipe(Effect.tap((next) => PubSub.publish(changes, next))),
          ),
        updateProviderInstance: () => Ref.get(ref),
        withSettingsSnapshot: (use) => sem.withPermits(1)(Ref.get(ref).pipe(Effect.flatMap(use))),
        streamChanges: Stream.fromPubSub(changes),
        subscribeChanges: PubSub.subscribe(changes).pipe(
          Effect.map((sub) => Stream.fromSubscription(sub)),
        ),
      };
      return service;
    }),
  );

const makeTurnInput = (input: {
  readonly threadId: ThreadId;
  readonly providerThread: Parameters<
    ProviderAdapter.ProviderAdapterV2SessionRuntime["startTurn"]
  >[0]["providerThread"];
  readonly instanceId: ProviderInstanceId;
  readonly model: string;
  readonly text: string;
  readonly runId: RunId;
  readonly attemptId: RunAttemptId;
  readonly runOrdinal: number;
  readonly runtimeMode?: "approval-required" | "auto-accept-edits" | "full-access";
  readonly maxRuntimeMode?: "approval-required" | "auto-accept-edits" | "full-access";
  readonly interactionMode?: "default" | "plan";
  readonly projectId?: ProjectId;
  readonly cwd?: string;
}): Parameters<ProviderAdapter.ProviderAdapterV2SessionRuntime["startTurn"]>[0] => ({
  threadId: input.threadId,
  appThread: {
    createdBy: "user",
    creationSource: "web",
    id: input.threadId,
    projectId: input.projectId ?? ProjectId.make("proj:gemini-test"),
    title: TrimmedNonEmptyString.make("Gemini test thread"),
    providerInstanceId: input.instanceId,
    modelSelection: {
      instanceId: input.instanceId,
      model: input.model,
    },
    runtimeMode: input.runtimeMode ?? "approval-required",
    interactionMode: input.interactionMode ?? "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: input.providerThread.id,
    lineage: {
      rootThreadId: input.threadId,
      parentThreadId: null,
      relationshipToParent: null,
    },
    forkedFrom: null,
    createdAt: DateTime.makeUnsafe("2026-12-16T00:00:00.000Z"),
    updatedAt: DateTime.makeUnsafe("2026-12-16T00:00:00.000Z"),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  },
  providerThread: input.providerThread,
  runId: input.runId,
  attemptId: input.attemptId,
  runOrdinal: PositiveInt.make(input.runOrdinal),
  providerTurnOrdinal: PositiveInt.make(input.runOrdinal),
  rootNodeId: NodeId.make(`node:${input.runId}`),
  modelSelection: {
    instanceId: input.instanceId,
    model: input.model,
  },
  runtimePolicy: {
    runtimeMode: input.runtimeMode ?? "approval-required",
    ...(input.maxRuntimeMode !== undefined ? { maxRuntimeMode: input.maxRuntimeMode } : {}),
    interactionMode: input.interactionMode ?? "default",
    cwd: input.cwd ?? "/workspace",
  },
  message: {
    messageId: MessageId.make(`msg:${input.runId}`),
    text: input.text,
    attachments: [],
    createdBy: "user",
    creationSource: "web",
  },
});

const collectUntilTerminal = (
  runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime,
  onEvent?: (
    event: ProviderAdapter.ProviderAdapterV2Event,
  ) => Effect.Effect<void, ProviderAdapter.ProviderAdapterV2Error>,
) =>
  Effect.gen(function* () {
    const collected: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
    yield* runtime.events.pipe(
      Stream.tap((event) =>
        Effect.gen(function* () {
          collected.push(event);
          if (onEvent) {
            yield* onEvent(event);
          }
        }),
      ),
      Stream.takeUntil((event) => event.type === "turn.terminal"),
      Stream.runDrain,
    );
    return collected;
  });

const startFakeMcpServer = (onToolCall: (name: string, args: Record<string, unknown>) => string) =>
  Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<{
          readonly url: string;
          readonly server: NodeHttp.Server;
          readonly toolCalls: Array<{
            readonly name: string;
            readonly args: Record<string, unknown>;
          }>;
        }>((resolve, reject) => {
          const toolCalls: Array<{
            readonly name: string;
            readonly args: Record<string, unknown>;
          }> = [];
          const server = NodeHttp.createServer((req, res) => {
            const chunks: Array<Buffer> = [];
            req.on("data", (chunk: Buffer) => chunks.push(chunk));
            req.on("end", () => {
              const body = Buffer.concat(chunks).toString("utf8");
              if (req.method === "DELETE") {
                res.writeHead(200);
                res.end();
                return;
              }
              const rpc = JSON.parse(body) as {
                readonly id?: number;
                readonly method: string;
                readonly params?: Record<string, unknown>;
              };
              const reply = (result: unknown) => {
                res.writeHead(200, {
                  "Content-Type": "application/json",
                  "Mcp-Session-Id": "mcp-test-session",
                });
                res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
              };
              if (rpc.method === "initialize") {
                reply({
                  protocolVersion: "2025-06-18",
                  capabilities: { tools: {} },
                  serverInfo: { name: "fake-ec-mcp", version: "1.0.0" },
                });
                return;
              }
              if (rpc.method === "notifications/initialized") {
                res.writeHead(202);
                res.end();
                return;
              }
              if (rpc.method === "tools/list") {
                reply({
                  tools: [
                    {
                      name: "ec_ws_read",
                      description: "Read a workspace file.",
                      inputSchema: {
                        type: "object",
                        properties: { path: { type: "string" } },
                        required: ["path"],
                        additionalProperties: false,
                      },
                    },
                    {
                      name: "ec_ws_replace",
                      description: "Edit a workspace file.",
                      inputSchema: {
                        type: "object",
                        properties: {
                          path: { type: "string" },
                          oldText: { type: "string" },
                          newText: { type: "string" },
                        },
                        required: ["path", "oldText", "newText"],
                        additionalProperties: false,
                      },
                    },
                  ],
                });
                return;
              }
              if (rpc.method === "tools/call") {
                const name = String(rpc.params?.name ?? "");
                const args = (rpc.params?.arguments ?? {}) as Record<string, unknown>;
                toolCalls.push({ name, args });
                const text = onToolCall(name, args);
                reply({
                  content: [{ type: "text", text }],
                  isError: false,
                });
                return;
              }
              res.writeHead(404);
              res.end();
            });
          });
          server.on("error", reject);
          server.listen(0, "127.0.0.1", () => {
            const addr = server.address();
            if (!addr || typeof addr === "string") {
              reject(new Error("Unexpected server address"));
              return;
            }
            resolve({ url: `http://127.0.0.1:${addr.port}/mcp`, server, toolCalls });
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

describe("GeminiProvider (Vertex AI standalone provider)", () => {
  effectIt.effect(
    "registers disabled by default, makes zero network calls when disabled, and validates strict global Vertex URLs",
    () =>
      Effect.gen(function* () {
        const configMap = deriveProviderInstanceConfigMap(DEFAULT_SERVER_SETTINGS);
        const defaultGemini = configMap[ProviderInstanceId.make("gemini")];
        expect(defaultGemini).toEqual({ driver: ProviderDriverKind.make("gemini") });

        let fetchCalls = 0;
        const transport: GeminiTestTransportService = {
          getAccessToken: () => {
            fetchCalls += 1;
            return "ya29.should-never-be-requested";
          },
          fetch: async () => {
            fetchCalls += 1;
            return new Response("{}", { status: 200 });
          },
        };

        const instance = yield* GeminiDriver.create({
          instanceId: ProviderInstanceId.make("gemini"),
          displayName: undefined,
          enabled: false,
          environment: [],
          config: GeminiDriver.defaultConfig(),
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
              NodeCrypto.layer,
            ),
          ),
          Effect.provideService(GeminiTestTransport, transport),
        );

        const snap: ServerProvider = yield* instance.snapshot.refresh;
        expect(snap.driver).toBe("gemini");
        expect(snap.displayName).toBe("Gemini API");
        expect(snap.enabled).toBe(false);
        expect(snap.status).toBe("disabled");
        expect(snap.models).toEqual([]);
        expect(snap.supportsTextGeneration).toBe(false);
        expect(fetchCalls).toBe(0);

        // Strict URL builders enforce global Vertex AI path and reject invalid projects/models.
        const countUrl = yield* buildVertexCountTokensUrl("my-gcp-project-1", "gemini-3.5-flash");
        expect(countUrl).toBe(
          "https://aiplatform.googleapis.com/v1/projects/my-gcp-project-1/locations/global/publishers/google/models/gemini-3.5-flash:countTokens",
        );
        const streamUrl = yield* buildVertexStreamGenerateContentUrl(
          "my-gcp-project-1",
          "gemini-3.1-flash-lite",
        );
        expect(streamUrl).toBe(
          "https://aiplatform.googleapis.com/v1/projects/my-gcp-project-1/locations/global/publishers/google/models/gemini-3.1-flash-lite:streamGenerateContent?alt=sse",
        );

        const badProject = yield* buildVertexCountTokensUrl(
          "../evil-host",
          "gemini-3.5-flash",
        ).pipe(Effect.result);
        expect(badProject._tag).toBe("Failure");

        const badModel = yield* buildVertexCountTokensUrl(
          "my-gcp-project-1",
          "gemini-unpriced-experimental",
        ).pipe(Effect.result);
        expect(badModel._tag).toBe("Failure");

        const adcRejectsExpressModel = yield* buildVertexCountTokensUrl(
          "my-gcp-project-1",
          "gemini-3-flash-preview",
        ).pipe(Effect.result);
        expect(adcRejectsExpressModel._tag).toBe("Failure");

        // Express mode URL builders target the fixed publisher endpoint with documented Express models only.
        const expressCountUrl = yield* buildVertexExpressCountTokensUrl("gemini-3-flash-preview");
        expect(expressCountUrl).toBe(
          "https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-3-flash-preview:countTokens",
        );
        const expressStreamUrl =
          yield* buildVertexExpressStreamGenerateContentUrl("gemini-3.1-pro-preview");
        expect(expressStreamUrl).toBe(
          "https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-3.1-pro-preview:streamGenerateContent?alt=sse",
        );
        const badExpressModel = yield* buildVertexExpressCountTokensUrl(
          "gemini-unpriced-experimental",
        ).pipe(Effect.result);
        expect(badExpressModel._tag).toBe("Failure");
        const expressRejectsAdcModel = yield* buildVertexExpressStreamGenerateContentUrl(
          "gemini-3.5-flash",
        ).pipe(Effect.result);
        expect(expressRejectsAdcModel._tag).toBe("Failure");
      }),
  );

  effectIt.effect(
    "supports encrypted API key mode without ADC or project ID, enforces zero-cap and independent spend gate, streams SSE, rejects stale sessions after rotation, and handles removal",
    () =>
      Effect.gen(function* () {
        let adcCalls = 0;
        let streamCallCount = 0;
        let nextCountTokens = 64;
        const observedRequests: Array<{
          readonly url: string;
          readonly headers: Headers;
          readonly redirect: RequestInit["redirect"];
        }> = [];
        const validKeys = new Set(["AQ.express-key-one-123456", "AQ.express-key-two-654321"]);

        const transport: GeminiTestTransportService = {
          getAccessToken: () => {
            adcCalls += 1;
            throw new Error("ADC must never be invoked in API key mode");
          },
          fetch: async (input, init) => {
            const url = String(input);
            const headers = new Headers(init?.headers);
            observedRequests.push({ url, headers, redirect: init?.redirect });
            const key = headers.get("x-goog-api-key") ?? "";
            if (!validKeys.has(key)) {
              return new Response(JSON.stringify({ error: { message: `Invalid key ${key}` } }), {
                status: 401,
              });
            }
            if (url.endsWith(":countTokens")) {
              if (
                url.includes("/models/gemini-3-flash-preview:countTokens") ||
                url.includes("/models/gemini-3.1-pro-preview:countTokens")
              ) {
                return new Response(JSON.stringify({ totalTokens: nextCountTokens }), {
                  status: 200,
                });
              }
              return new Response(JSON.stringify({ error: { message: "Not found" } }), {
                status: 404,
              });
            }
            if (url.includes(":streamGenerateContent?alt=sse")) {
              streamCallCount += 1;
              const promptTokens = nextCountTokens;
              return new Response(
                makeSseStream([
                  {
                    responseId: `resp_apikey_${streamCallCount}`,
                    candidates: [
                      {
                        content: { role: "model", parts: [{ text: "Hello via API key!" }] },
                        finishReason: "STOP",
                      },
                    ],
                    usageMetadata: {
                      promptTokenCount: promptTokens,
                      cachedContentTokenCount: 0,
                      candidatesTokenCount: 100,
                      thoughtsTokenCount: 0,
                    },
                  },
                ]),
                { status: 200, headers: { "Content-Type": "text/event-stream" } },
              );
            }
            return new Response("not found", { status: 404 });
          },
        };

        const settingsLayer = makeSettingsLayer({
          ...DEFAULT_SERVER_SETTINGS,
          geminiApiBudget: {
            monthlySpendLimitMicroUsd: 0,
            billingPeriodAnchorDay: 1,
            maxConcurrentRequests: 1,
            maxOutputTokens: 1_024,
          },
          openaiApiBudget: {
            monthlySpendLimitMicroUsd: 10_000_000,
            billingPeriodAnchorDay: 1,
            maxConcurrentRequests: 2,
            maxOutputTokens: 4_096,
          },
        });
        const baseLayer = Layer.mergeAll(
          Sqlite.layerMemory,
          settingsLayer,
          NodeCrypto.layer,
          NodeServices.layer,
          TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
        );
        const fullLayer = Layer.mergeAll(
          GeminiAccountingServer.layerLive,
          OpenAIAccountingServer.layerWithOptions(),
        ).pipe(Layer.provideMerge(baseLayer));

        yield* Effect.gen(function* () {
          const settings = yield* ServerSettingsService;
          const geminiAccounting = yield* GeminiAccountingServer.GeminiAccounting;
          const openAiAccounting = yield* OpenAIAccounting;
          const instanceId = ProviderInstanceId.make("gemini-express");

          const instance = yield* GeminiDriver.create({
            instanceId,
            displayName: "Gemini Express",
            enabled: true,
            environment: [],
            config: { enabled: true, authMode: "api-key", gcpProjectId: "" },
          });

          // Initial unauthenticated snapshot allows auth interaction and does not require a project ID.
          const unauthSnap = yield* instance.snapshot.refresh;
          expect(unauthSnap.status).toBe("warning");
          expect(unauthSnap.auth.status).toBe("unauthenticated");
          expect(unauthSnap.auth.canLogout).toBe(false);
          expect(unauthSnap.setup?.canAuthenticate).toBe(true);
          expect(adcCalls).toBe(0);

          // Connect key via credentials interaction flow.
          const submitApiKey = (sessionId: string, apiKey: string) =>
            Effect.gen(function* () {
              const started = yield* instance.auth!.start(sessionId, Effect.void, "gemini-api-key");
              const prompt =
                started.interaction?.type === "credentials"
                  ? started
                  : Option.getOrThrow(
                      yield* instance.auth!.subscribe(sessionId).pipe(
                        Stream.filter(
                          (state) =>
                            state.interaction?.type === "credentials" ||
                            state.phase === "failed" ||
                            state.phase === "succeeded",
                        ),
                        Stream.runHead,
                      ),
                    );
              expect(prompt.interaction?.type).toBe("credentials");
              yield* instance.auth!.respond!(sessionId, {
                instanceId,
                flowId: prompt.flowId!,
                interactionId: prompt.interaction!.id,
                response: {
                  type: "credentials",
                  values: { apiKey },
                },
              });
              return Option.getOrThrow(
                yield* instance.auth!.subscribe(sessionId).pipe(
                  Stream.filter(
                    (state) =>
                      state.phase === "succeeded" ||
                      state.phase === "failed" ||
                      state.phase === "cancelled",
                  ),
                  Stream.runHead,
                ),
              );
            });
          const connectResult = yield* submitApiKey("auth-sess-1", "AQ.express-key-one-123456");
          expect(connectResult.phase).toBe("succeeded");

          // Immediate guarded turn execution right after auth succeeds (before any extra refresh).
          const runtime = yield* instance.orchestrationAdapter.openSession({
            providerSessionId: ProviderSessionId.make("sess:gemini-apikey-1"),
            threadId: ThreadId.make("thread:gemini-apikey-1"),
            modelSelection: { instanceId, model: "gemini-3.1-pro-preview" },
            runtimePolicy: {
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });
          const providerThread = yield* runtime.ensureThread({
            threadId: ThreadId.make("thread:gemini-apikey-1"),
            modelSelection: { instanceId, model: "gemini-3.1-pro-preview" },
            runtimePolicy: {
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });

          // 0. Unsupported ADC-only model ID is rejected in API key mode before any network request.
          const countBeforeReject = observedRequests.length;
          const badModelFiber = yield* Effect.forkChild(collectUntilTerminal(runtime));
          yield* runtime.startTurn(
            makeTurnInput({
              threadId: ThreadId.make("thread:gemini-apikey-1"),
              providerThread,
              instanceId,
              model: "gemini-3.5-flash",
              text: "Unsupported route ID in key mode",
              runId: RunId.make("run:apikey-bad-model"),
              attemptId: RunAttemptId.make("attempt:apikey-bad-model"),
              runOrdinal: 1,
            }),
          );
          const badModelEvents = yield* Fiber.join(badModelFiber);
          const badModelTerminal = badModelEvents.find((e) => e.type === "turn.terminal");
          expect(
            badModelTerminal?.type === "turn.terminal" &&
              badModelTerminal.status === "failed" &&
              badModelTerminal.failure.code,
          ).toBe("unknown_model_pricing");
          expect(observedRequests.length).toBe(countBeforeReject);

          // 1. $0 cap blocks streamGenerateContent even in API key mode.
          const zeroCapFiber = yield* Effect.forkChild(collectUntilTerminal(runtime));
          yield* runtime.startTurn(
            makeTurnInput({
              threadId: ThreadId.make("thread:gemini-apikey-1"),
              providerThread,
              instanceId,
              model: "gemini-3.1-pro-preview",
              text: "Blocked by zero cap",
              runId: RunId.make("run:apikey-zero"),
              attemptId: RunAttemptId.make("attempt:apikey-zero"),
              runOrdinal: 2,
            }),
          );
          const zeroEvents = yield* Fiber.join(zeroCapFiber);
          const zeroTerminal = zeroEvents.find((e) => e.type === "turn.terminal");
          expect(
            zeroTerminal?.type === "turn.terminal" &&
              zeroTerminal.status === "failed" &&
              zeroTerminal.failure.code,
          ).toBe("budget_unconfigured_zero_cap");
          expect(streamCallCount).toBe(0);

          const readySnap = yield* instance.snapshot.refresh;
          expect(readySnap.status).toBe("ready");
          expect(readySnap.auth.status).toBe("authenticated");
          expect(readySnap.auth.type).toBe("api-key");
          expect(readySnap.auth.canLogout).toBe(true);
          expect(readySnap.models.map((m) => m.slug)).toEqual([
            "gemini-3-flash-preview",
            "gemini-3.1-pro-preview",
          ]);
          expect(readySnap.usageLimits?.localBudget?.monthlySpendLimitMicroUsd).toBe(0);

          // 2. Raise Gemini cap and stream a >200k turn on gemini-3.1-pro-preview via Express endpoint.
          yield* settings.updateSettings({
            geminiApiBudget: { monthlySpendLimitMicroUsd: 5_000_000 },
          });
          nextCountTokens = 200_001;
          const turnFiber = yield* Effect.forkChild(collectUntilTerminal(runtime));
          yield* runtime.startTurn(
            makeTurnInput({
              threadId: ThreadId.make("thread:gemini-apikey-1"),
              providerThread,
              instanceId,
              model: "gemini-3.1-pro-preview",
              text: "Hello API key",
              runId: RunId.make("run:apikey-1"),
              attemptId: RunAttemptId.make("attempt:apikey-1"),
              runOrdinal: 3,
            }),
          );
          const turnEvents = yield* Fiber.join(turnFiber);
          const turnTerminal = turnEvents.find((e) => e.type === "turn.terminal");
          expect(turnTerminal?.type === "turn.terminal" && turnTerminal.status).toBe("completed");
          expect(streamCallCount).toBe(1);
          expect(adcCalls).toBe(0);

          const streamReq = observedRequests.find((r) =>
            r.url.includes(":streamGenerateContent?alt=sse"),
          );
          expect(streamReq?.url).toBe(
            "https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-3.1-pro-preview:streamGenerateContent?alt=sse",
          );
          expect(streamReq?.headers.get("x-goog-api-key")).toBe("AQ.express-key-one-123456");
          expect(streamReq?.headers.get("authorization")).toBeNull();
          expect(streamReq?.headers.get("x-goog-user-project")).toBeNull();
          expect(streamReq?.redirect).toBe("error");

          // Independent Gemini spend settled at >200k Pro tier: 200,001*$4 + 100*$18 = 800,004 + 1,800 = 801,804 micro-USD.
          const geminiSnap = yield* geminiAccounting.snapshot({ scope: "application" });
          expect(geminiSnap.settledSpendMicroUsd).toBe(801_804);
          const openAiSnap = yield* openAiAccounting.snapshot({ scope: "application" });
          expect(openAiSnap.settledSpendMicroUsd).toBe(0);

          // 3. Rotating key rejects turns on the stale session opened under the old credential epoch.
          nextCountTokens = 64;
          const rotateResult = yield* submitApiKey("auth-sess-rotate", "AQ.express-key-two-654321");
          expect(rotateResult.phase).toBe("succeeded");
          const staleTurnFiber = yield* Effect.forkChild(collectUntilTerminal(runtime));
          yield* runtime.startTurn(
            makeTurnInput({
              threadId: ThreadId.make("thread:gemini-apikey-1"),
              providerThread,
              instanceId,
              model: "gemini-3.1-pro-preview",
              text: "Should fail on stale session",
              runId: RunId.make("run:apikey-stale"),
              attemptId: RunAttemptId.make("attempt:apikey-stale"),
              runOrdinal: 4,
            }),
          );
          const staleEvents = yield* Fiber.join(staleTurnFiber);
          const staleTerminal = staleEvents.find((e) => e.type === "turn.terminal");
          expect(
            staleTerminal?.type === "turn.terminal" &&
              staleTerminal.status === "failed" &&
              staleTerminal.failure.code,
          ).toBe("unauthorized");
          expect(streamCallCount).toBe(1);

          // 4. Logout clears credential and returns snapshot to unauthenticated.
          yield* instance.auth!.logout(Effect.void);
          const afterLogoutSnap = yield* instance.snapshot.refresh;
          expect(afterLogoutSnap.auth.status).toBe("unauthenticated");
          expect(afterLogoutSnap.auth.canLogout).toBe(false);
          expect(afterLogoutSnap.models).toEqual([]);
          expect(adcCalls).toBe(0);
        }).pipe(Effect.provide(fullLayer), Effect.provideService(GeminiTestTransport, transport));
      }),
  );

  effectIt.effect(
    "verifies Vertex AI access via non-billable countTokens, populates constrained catalog, redacts auth errors, and exposes independent localBudget",
    () =>
      Effect.gen(function* () {
        const requests: Array<{ readonly url: string; readonly headers: Headers }> = [];
        const transport: GeminiTestTransportService = {
          getAccessToken: () => "ya29.fake-adc-token-secret-value",
          fetch: async (input, init) => {
            const url = String(input);
            const headers = new Headers(init?.headers);
            requests.push({ url, headers });
            if (url.includes("gemini-3.1-flash-lite:countTokens")) {
              return new Response(JSON.stringify({ totalTokens: 4 }), { status: 200 });
            }
            if (url.includes("gemini-3.5-flash:countTokens")) {
              return new Response(JSON.stringify({ error: { message: "Model not enabled" } }), {
                status: 404,
              });
            }
            return new Response("unexpected", { status: 500 });
          },
        };

        const settingsLayer = makeSettingsLayer({
          ...DEFAULT_SERVER_SETTINGS,
          geminiApiBudget: {
            monthlySpendLimitMicroUsd: 5_000_000,
            billingPeriodAnchorDay: 1,
            maxConcurrentRequests: 2,
            maxOutputTokens: 2_048,
          },
        });
        const accountingLayer = Layer.mergeAll(
          GeminiAccountingServer.layerLive.pipe(
            Layer.provide(settingsLayer),
            Layer.provide(Sqlite.layerMemory),
            Layer.provide(NodeCrypto.layer),
          ),
          Layer.mergeAll(
            TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
            NodeCrypto.layer,
          ),
        );

        const snap = yield* Effect.gen(function* () {
          const instance = yield* GeminiDriver.create({
            instanceId: ProviderInstanceId.make("gemini-prod"),
            displayName: "Gemini Prod",
            enabled: true,
            environment: [],
            config: { enabled: true, authMode: "adc", gcpProjectId: "acme-prod-123" },
          });
          return yield* instance.snapshot.refresh;
        }).pipe(
          Effect.provide(accountingLayer),
          Effect.provideService(GeminiTestTransport, transport),
        );

        expect(requests.slice(0, 2).map((r) => r.url)).toEqual([
          "https://aiplatform.googleapis.com/v1/projects/acme-prod-123/locations/global/publishers/google/models/gemini-3.1-flash-lite:countTokens",
          "https://aiplatform.googleapis.com/v1/projects/acme-prod-123/locations/global/publishers/google/models/gemini-3.5-flash:countTokens",
        ]);
        expect(
          requests.every(
            (r) =>
              r.url.startsWith(
                "https://aiplatform.googleapis.com/v1/projects/acme-prod-123/locations/global/publishers/google/models/",
              ) && r.url.endsWith(":countTokens"),
          ),
        ).toBe(true);
        expect(requests[0]!.headers.get("authorization")).toBe(
          "Bearer ya29.fake-adc-token-secret-value",
        );
        expect(requests[0]!.headers.get("x-goog-user-project")).toBe("acme-prod-123");

        expect(snap.status).toBe("ready");
        expect(snap.auth.status).toBe("authenticated");
        expect(snap.auth.workspaceId).toBe("acme-prod-123");
        expect(snap.models.map((m) => m.slug)).toEqual(["gemini-3.1-flash-lite"]);
        expect(snap.usageLimits?.localBudget?.monthlySpendLimitMicroUsd).toBe(5_000_000);
        expect(snap.usageLimits?.windows[0]?.id).toBe("gemini-local-monthly-spend");

        // Auth failure redacts secrets in snapshot message.
        const failedTransport: GeminiTestTransportService = {
          getAccessToken: () => "ya29.super-secret-leak-check",
          fetch: async () =>
            new Response(
              JSON.stringify({
                error: {
                  message: "Invalid credential Bearer ya29.super-secret-leak-check rejected",
                },
              }),
              { status: 401 },
            ),
        };
        const failedSnap = yield* Effect.gen(function* () {
          const instance = yield* GeminiDriver.create({
            instanceId: ProviderInstanceId.make("gemini-fail"),
            displayName: undefined,
            enabled: true,
            environment: [],
            config: { enabled: true, authMode: "adc", gcpProjectId: "acme-prod-123" },
          });
          return yield* instance.snapshot.refresh;
        }).pipe(
          Effect.provide(accountingLayer),
          Effect.provideService(GeminiTestTransport, failedTransport),
        );
        expect(failedSnap.status).toBe("error");
        expect(failedSnap.auth.status).toBe("unauthenticated");
        expect(failedSnap.message).not.toContain("super-secret-leak-check");
        expect(failedSnap.usageLimits).toBeUndefined();
      }),
  );

  effectIt.effect(
    "blocks billable dispatch on $0 cap, streams multi-turn follow-ups with enforced maxOutputTokens, and keeps OpenAI ledger independent",
    () =>
      Effect.gen(function* () {
        const countBodies: Array<Record<string, unknown>> = [];
        const streamBodies: Array<{
          readonly url: string;
          readonly body: Record<string, unknown>;
        }> = [];
        let streamCallCount = 0;

        const transport: GeminiTestTransportService = {
          getAccessToken: () => "ya29.fake-token",
          fetch: async (input, init) => {
            const url = String(input);
            const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
            if (url.endsWith(":countTokens")) {
              countBodies.push(parsed);
              return new Response(JSON.stringify({ totalTokens: 120 }), { status: 200 });
            }
            if (url.includes(":streamGenerateContent?alt=sse")) {
              streamCallCount += 1;
              streamBodies.push({ url, body: parsed });
              if (streamCallCount === 1) {
                return new Response(
                  makeSseStream([
                    {
                      responseId: "resp_turn_1",
                      candidates: [
                        {
                          content: {
                            role: "model",
                            parts: [{ thought: true, text: "Analyzing prompt..." }],
                          },
                        },
                      ],
                    },
                    {
                      responseId: "resp_turn_1",
                      candidates: [
                        {
                          content: { role: "model", parts: [{ text: "Hello " }] },
                        },
                      ],
                    },
                    {
                      responseId: "resp_turn_1",
                      candidates: [
                        {
                          content: { role: "model", parts: [{ text: "from Vertex!" }] },
                          finishReason: "STOP",
                        },
                      ],
                      usageMetadata: {
                        promptTokenCount: 120,
                        cachedContentTokenCount: 20,
                        candidatesTokenCount: 40,
                        thoughtsTokenCount: 15,
                      },
                    },
                  ]),
                  { status: 200, headers: { "Content-Type": "text/event-stream" } },
                );
              }
              return new Response(
                makeSseStream([
                  {
                    responseId: "resp_turn_2",
                    candidates: [
                      {
                        content: { role: "model", parts: [{ text: "Follow-up confirmed." }] },
                        finishReason: "STOP",
                      },
                    ],
                    usageMetadata: {
                      promptTokenCount: 180,
                      cachedContentTokenCount: 0,
                      candidatesTokenCount: 25,
                      thoughtsTokenCount: 5,
                    },
                  },
                ]),
                { status: 200, headers: { "Content-Type": "text/event-stream" } },
              );
            }
            return new Response("not found", { status: 404 });
          },
        };

        const sqliteLayer = Sqlite.layerMemory;
        const settingsLayer = makeSettingsLayer({
          ...DEFAULT_SERVER_SETTINGS,
          // Default $0 cap for Gemini; non-zero for OpenAI to prove independence.
          geminiApiBudget: {
            monthlySpendLimitMicroUsd: 0,
            billingPeriodAnchorDay: 1,
            maxConcurrentRequests: 1,
            maxOutputTokens: 2_048,
          },
          openaiApiBudget: {
            monthlySpendLimitMicroUsd: 10_000_000,
            billingPeriodAnchorDay: 1,
            maxConcurrentRequests: 2,
            maxOutputTokens: 4_096,
          },
        });
        const baseLayer = Layer.mergeAll(
          sqliteLayer,
          settingsLayer,
          NodeCrypto.layer,
          NodeServices.layer,
          Layer.mergeAll(
            TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
            NodeCrypto.layer,
          ),
        );
        const accountingLayer = Layer.mergeAll(
          GeminiAccountingServer.layerLive,
          OpenAIAccountingServer.layerWithOptions(),
        ).pipe(Layer.provideMerge(baseLayer));

        yield* Effect.gen(function* () {
          const settings = yield* ServerSettingsService;
          const geminiAccounting = yield* GeminiAccountingServer.GeminiAccounting;
          const openAiAccounting = yield* OpenAIAccounting;
          const instanceId = ProviderInstanceId.make("gemini-main");

          const instance = yield* GeminiDriver.create({
            instanceId,
            displayName: undefined,
            enabled: true,
            environment: [],
            config: { enabled: true, authMode: "adc", gcpProjectId: "billing-proj-99" },
          });

          const runtime = yield* instance.orchestrationAdapter.openSession({
            providerSessionId: ProviderSessionId.make("sess:gemini-1"),
            threadId: ThreadId.make("thread:gemini-1"),
            modelSelection: { instanceId, model: "gemini-3.5-flash" },
            runtimePolicy: {
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });
          const providerThread = yield* runtime.ensureThread({
            threadId: ThreadId.make("thread:gemini-1"),
            modelSelection: { instanceId, model: "gemini-3.5-flash" },
            runtimePolicy: {
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });

          // 1. Zero-cap blocks before streamGenerateContent dispatch.
          const zeroCapEventsFiber = yield* Effect.forkChild(collectUntilTerminal(runtime));
          yield* runtime.startTurn(
            makeTurnInput({
              threadId: ThreadId.make("thread:gemini-1"),
              providerThread,
              instanceId,
              model: "gemini-3.5-flash",
              text: "Should be blocked by $0 cap",
              runId: RunId.make("run:zero-cap"),
              attemptId: RunAttemptId.make("attempt:zero-cap"),
              runOrdinal: 1,
            }),
          );
          const zeroCapEvents = yield* Fiber.join(zeroCapEventsFiber);
          const zeroCapTerminal = zeroCapEvents.find((e) => e.type === "turn.terminal");
          expect(zeroCapTerminal?.type === "turn.terminal" && zeroCapTerminal.status).toBe(
            "failed",
          );
          expect(
            zeroCapTerminal?.type === "turn.terminal" &&
              zeroCapTerminal.status === "failed" &&
              zeroCapTerminal.failure.code,
          ).toBe("budget_unconfigured_zero_cap");
          expect(streamCallCount).toBe(0);

          // 2. Enable $5 Gemini cap and run streaming turn 1.
          yield* settings.updateSettings({
            geminiApiBudget: { monthlySpendLimitMicroUsd: 5_000_000 },
          });
          const turn1Fiber = yield* Effect.forkChild(collectUntilTerminal(runtime));
          yield* runtime.startTurn(
            makeTurnInput({
              threadId: ThreadId.make("thread:gemini-1"),
              providerThread,
              instanceId,
              model: "gemini-3.5-flash",
              text: "Say hello",
              runId: RunId.make("run:turn-1"),
              attemptId: RunAttemptId.make("attempt:turn-1"),
              runOrdinal: 2,
            }),
          );
          const turn1Events = yield* Fiber.join(turn1Fiber);
          const turn1Terminal = turn1Events.find((e) => e.type === "turn.terminal");
          expect(turn1Terminal?.type === "turn.terminal" && turn1Terminal.status).toBe("completed");
          expect(streamCallCount).toBe(1);
          expect(streamBodies[0]!.url).toBe(
            "https://aiplatform.googleapis.com/v1/projects/billing-proj-99/locations/global/publishers/google/models/gemini-3.5-flash:streamGenerateContent?alt=sse",
          );
          expect(streamBodies[0]!.body.generationConfig).toEqual({ maxOutputTokens: 2_048 });

          const assistantMsgs = turn1Events.filter(
            (
              e,
            ): e is Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "message.updated" }> =>
              e.type === "message.updated",
          );
          expect(assistantMsgs.some((m) => m.message.streaming === true)).toBe(true);
          expect(assistantMsgs.at(-1)?.message.text).toBe("Hello from Vertex!");
          expect(assistantMsgs.at(-1)?.message.streaming).toBe(false);

          const reasoningItems = turn1Events.filter(
            (
              e,
            ): e is Extract<
              ProviderAdapter.ProviderAdapterV2Event,
              { type: "turn_item.updated" }
            > => e.type === "turn_item.updated" && e.turnItem.type === "reasoning",
          );
          const lastReasoning = reasoningItems.at(-1)?.turnItem;
          expect(lastReasoning?.type === "reasoning" ? lastReasoning.text : "").toBe(
            "Analyzing prompt...",
          );

          // 3. Multi-turn follow-up includes turn 1 history in both countTokens and streamGenerateContent.
          const turn2Fiber = yield* Effect.forkChild(collectUntilTerminal(runtime));
          yield* runtime.startTurn(
            makeTurnInput({
              threadId: ThreadId.make("thread:gemini-1"),
              providerThread,
              instanceId,
              model: "gemini-3.5-flash",
              text: "And follow up",
              runId: RunId.make("run:turn-2"),
              attemptId: RunAttemptId.make("attempt:turn-2"),
              runOrdinal: 3,
            }),
          );
          const turn2Events = yield* Fiber.join(turn2Fiber);
          const turn2Terminal = turn2Events.find((e) => e.type === "turn.terminal");
          expect(turn2Terminal?.type === "turn.terminal" && turn2Terminal.status).toBe("completed");
          expect(streamCallCount).toBe(2);
          const turn2Contents = streamBodies[1]!.body.contents as Array<{
            readonly role: string;
            readonly parts: ReadonlyArray<{ readonly text?: string }>;
          }>;
          expect(turn2Contents.map((c) => c.role)).toEqual(["user", "model", "user"]);
          expect(turn2Contents[2]!.parts[0]!.text).toBe("And follow up");

          // Verify Gemini accounting settled both turns (including thoughts/cache) while OpenAI stayed 0.
          const geminiSnap = yield* geminiAccounting.snapshot({ scope: "application" });
          expect(geminiSnap.settledSpendMicroUsd).toBeGreaterThan(0);
          expect(geminiSnap.activeReservedMicroUsd).toBe(0);
          expect(geminiSnap.unresolvedHoldMicroUsd).toBe(0);

          const openAiSnap = yield* openAiAccounting.snapshot({ scope: "application" });
          expect(openAiSnap.settledSpendMicroUsd).toBe(0);
          expect(openAiSnap.activeReservedMicroUsd).toBe(0);
          expect(openAiSnap.unresolvedHoldMicroUsd).toBe(0);
        }).pipe(
          Effect.provide(accountingLayer),
          Effect.provideService(GeminiTestTransport, transport),
        );
      }),
  );

  effectIt.live(
    "executes approved MCP coding tools, preserves thoughtSignature across tool rounds, and gates every round",
    () =>
      Effect.gen(function* () {
        const fakeMcp = yield* startFakeMcpServer(
          (name, args) => `executed ${name} on ${String(args.path ?? "")}`,
        );
        const countRequests: Array<Record<string, unknown>> = [];
        const streamRequests: Array<Record<string, unknown>> = [];
        let round = 0;

        const transport: GeminiTestTransportService = {
          getAccessToken: () => "ya29.tool-token",
          fetch: async (input, init) => {
            const url = String(input);
            const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
            if (url.endsWith(":countTokens")) {
              countRequests.push(parsed);
              return new Response(
                JSON.stringify({ totalTokens: 200 + countRequests.length * 50 }),
                {
                  status: 200,
                },
              );
            }
            if (url.includes(":streamGenerateContent?alt=sse")) {
              round += 1;
              streamRequests.push(parsed);
              if (round === 1) {
                return new Response(
                  makeSseStream([
                    {
                      responseId: "resp_tool_round_1",
                      candidates: [
                        {
                          content: {
                            role: "model",
                            parts: [
                              {
                                thought: true,
                                text: "I should update hello.ts.",
                                thoughtSignature: "sig_thought_opaque_1",
                              },
                              {
                                functionCall: {
                                  id: "fc_1",
                                  name: "ec_ws_replace",
                                  args: {
                                    path: "src/hello.ts",
                                    oldText: "a",
                                    newText: "b",
                                  },
                                },
                                thoughtSignature: "sig_fc_opaque_2",
                              },
                            ],
                          },
                          finishReason: "STOP",
                        },
                      ],
                      usageMetadata: {
                        promptTokenCount: 250,
                        candidatesTokenCount: 30,
                        thoughtsTokenCount: 20,
                      },
                    },
                  ]),
                  { status: 200, headers: { "Content-Type": "text/event-stream" } },
                );
              }
              return new Response(
                makeSseStream([
                  {
                    responseId: "resp_tool_round_2",
                    candidates: [
                      {
                        content: {
                          role: "model",
                          parts: [{ text: "Updated src/hello.ts successfully." }],
                        },
                        finishReason: "STOP",
                      },
                    ],
                    usageMetadata: {
                      promptTokenCount: 300,
                      candidatesTokenCount: 20,
                      thoughtsTokenCount: 0,
                    },
                  },
                ]),
                { status: 200, headers: { "Content-Type": "text/event-stream" } },
              );
            }
            return new Response("not found", { status: 404 });
          },
        };

        const settingsLayer = makeSettingsLayer({
          ...DEFAULT_SERVER_SETTINGS,
          geminiApiBudget: {
            monthlySpendLimitMicroUsd: 5_000_000,
            billingPeriodAnchorDay: 1,
            maxConcurrentRequests: 2,
            maxOutputTokens: 4_096,
          },
        });
        const baseLayer = Layer.mergeAll(
          Sqlite.layerMemory,
          settingsLayer,
          NodeCrypto.layer,
          NodeServices.layer,
          McpProviderSessions.layer,
          Layer.mergeAll(
            TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
            NodeCrypto.layer,
          ),
        );
        const layer = GeminiAccountingServer.layerLive.pipe(Layer.provideMerge(baseLayer));

        yield* Effect.gen(function* () {
          const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
          const geminiAccounting = yield* GeminiAccountingServer.GeminiAccounting;
          const instanceId = ProviderInstanceId.make("gemini-coder");
          const threadId = ThreadId.make("thread:gemini-tool");

          yield* mcpSessions.set({
            environmentId: EnvironmentId.make("env-local"),
            threadId,
            providerInstanceId: instanceId,
            providerSessionId: ProviderSessionId.make("sess:gemini-tool"),
            endpoint: fakeMcp.url,
            authorizationHeader: "Bearer ec-mcp-test-secret",
            browserToolsAvailable: false,
          });

          const instance = yield* GeminiDriver.create({
            instanceId,
            displayName: undefined,
            enabled: true,
            environment: [],
            config: { enabled: true, authMode: "adc", gcpProjectId: "coding-proj-42" },
          });
          const runtime = yield* instance.orchestrationAdapter.openSession({
            providerSessionId: ProviderSessionId.make("sess:gemini-tool"),
            threadId,
            modelSelection: { instanceId, model: "gemini-3.5-flash" },
            runtimePolicy: {
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });
          const providerThread = yield* runtime.ensureThread({
            threadId,
            modelSelection: { instanceId, model: "gemini-3.5-flash" },
            runtimePolicy: {
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });

          const approvalRequests: Array<string> = [];
          const eventsFiber = yield* Effect.forkChild(
            collectUntilTerminal(runtime, (event) =>
              Effect.gen(function* () {
                if (
                  event.type === "runtime_request.updated" &&
                  event.runtimeRequest.status === "pending"
                ) {
                  approvalRequests.push(event.runtimeRequest.kind);
                  yield* runtime.respondToRuntimeRequest({
                    requestId: event.runtimeRequest.id,
                    decision: "accept",
                  });
                }
              }),
            ),
          );

          yield* runtime.startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              model: "gemini-3.5-flash",
              text: "Edit src/hello.ts",
              runId: RunId.make("run:tool-turn"),
              attemptId: RunAttemptId.make("attempt:tool-turn"),
              runOrdinal: 1,
              runtimeMode: "approval-required",
            }),
          );

          const events = yield* Fiber.join(eventsFiber);
          const terminal = events.find((e) => e.type === "turn.terminal");
          expect(terminal?.type === "turn.terminal" && terminal.status).toBe("completed");
          expect(approvalRequests).toEqual(["file-change"]);
          expect(fakeMcp.toolCalls).toEqual([
            { name: "ec_ws_replace", args: { path: "src/hello.ts", oldText: "a", newText: "b" } },
          ]);

          // Both rounds ran countTokens with exact same contents, systemInstruction, and local tools
          // (excluding the driver's initial ping verification probes).
          const turnCountRequests = countRequests.filter(
            (body) => body.systemInstruction !== undefined,
          );
          expect(turnCountRequests).toHaveLength(2);
          expect(streamRequests).toHaveLength(2);
          expect(turnCountRequests[0]).toEqual({
            contents: streamRequests[0]!.contents,
            systemInstruction: streamRequests[0]!.systemInstruction,
            tools: streamRequests[0]!.tools,
          });
          expect(turnCountRequests[1]).toEqual({
            contents: streamRequests[1]!.contents,
            systemInstruction: streamRequests[1]!.systemInstruction,
            tools: streamRequests[1]!.tools,
          });

          // Verify thoughtSignature preserved verbatim on model parts in round 2!
          const round2Contents = streamRequests[1]!.contents as Array<{
            readonly role: string;
            readonly parts: ReadonlyArray<Record<string, unknown>>;
          }>;
          expect(round2Contents.map((c) => c.role)).toEqual(["user", "model", "user"]);
          expect(round2Contents[1]!.parts).toEqual([
            {
              thought: true,
              text: "I should update hello.ts.",
              thoughtSignature: "sig_thought_opaque_1",
            },
            {
              functionCall: {
                id: "fc_1",
                name: "ec_ws_replace",
                args: { path: "src/hello.ts", oldText: "a", newText: "b" },
              },
              thoughtSignature: "sig_fc_opaque_2",
            },
          ]);
          expect(round2Contents[2]!.parts).toEqual([
            {
              functionResponse: {
                id: "fc_1",
                name: "ec_ws_replace",
                response: { output: "executed ec_ws_replace on src/hello.ts" },
              },
            },
          ]);

          const attribution = yield* geminiAccounting.listAttribution({
            providerInstanceId: instanceId,
          });
          expect(attribution[0]?.settledRequestCount).toBe(2);
          expect(attribution[0]?.gcpProjectId).toBe("coding-proj-42");
          expect(attribution[0]?.gcpLocation).toBe("global");
        }).pipe(Effect.provide(layer), Effect.provideService(GeminiTestTransport, transport));
      }),
  );

  effectIt.effect(
    "records unresolved_hold on cancellation and incomplete stream without auto-retrying billable dispatch",
    () =>
      Effect.gen(function* () {
        let streamDispatches = 0;
        let resolveStreamStarted!: () => void;
        const streamStarted = new Promise<void>((resolve) => {
          resolveStreamStarted = resolve;
        });

        const transport: GeminiTestTransportService = {
          getAccessToken: () => "ya29.cancel-token",
          fetch: async (input, init) => {
            const url = String(input);
            if (url.endsWith(":countTokens")) {
              return new Response(JSON.stringify({ totalTokens: 100 }), { status: 200 });
            }
            if (url.includes(":streamGenerateContent?alt=sse")) {
              streamDispatches += 1;
              if (streamDispatches === 1) {
                return new Response(
                  makeSseStream(
                    [
                      {
                        responseId: "resp_cancelled_1",
                        candidates: [{ content: { role: "model", parts: [{ text: "Partial " }] } }],
                      },
                    ],
                    {
                      holdOpenUntilAbort: init?.signal ?? undefined,
                      onStarted: () => {
                        resolveStreamStarted();
                      },
                    },
                  ),
                  { status: 200, headers: { "Content-Type": "text/event-stream" } },
                );
              }
              // Second test case: stream closes without finishReason.
              return new Response(
                makeSseStream([
                  {
                    responseId: "resp_incomplete_2",
                    candidates: [{ content: { role: "model", parts: [{ text: "Cut off" }] } }],
                  },
                ]),
                { status: 200, headers: { "Content-Type": "text/event-stream" } },
              );
            }
            return new Response("not found", { status: 404 });
          },
        };

        const settingsLayer = makeSettingsLayer({
          ...DEFAULT_SERVER_SETTINGS,
          geminiApiBudget: {
            monthlySpendLimitMicroUsd: 5_000_000,
            billingPeriodAnchorDay: 1,
            maxConcurrentRequests: 2,
            maxOutputTokens: 1_024,
          },
        });
        const baseLayer = Layer.mergeAll(
          Sqlite.layerMemory,
          settingsLayer,
          NodeCrypto.layer,
          NodeServices.layer,
          Layer.mergeAll(
            TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
            NodeCrypto.layer,
          ),
        );
        const layer = GeminiAccountingServer.layerLive.pipe(Layer.provideMerge(baseLayer));

        yield* Effect.gen(function* () {
          const accounting = yield* GeminiAccountingServer.GeminiAccounting;
          const instanceId = ProviderInstanceId.make("gemini-cancel");
          const threadId = ThreadId.make("thread:gemini-cancel");

          const instance = yield* GeminiDriver.create({
            instanceId,
            displayName: undefined,
            enabled: true,
            environment: [],
            config: { enabled: true, authMode: "adc", gcpProjectId: "cancel-proj-1" },
          });
          const runtime = yield* instance.orchestrationAdapter.openSession({
            providerSessionId: ProviderSessionId.make("sess:gemini-cancel"),
            threadId,
            modelSelection: { instanceId, model: "gemini-3.1-flash-lite" },
            runtimePolicy: {
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });
          const providerThread = yield* runtime.ensureThread({
            threadId,
            modelSelection: { instanceId, model: "gemini-3.1-flash-lite" },
            runtimePolicy: {
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });

          // 1. Interrupt in-flight stream -> unresolved_hold, zero retries, interrupted terminal.
          let capturedTurnId:
            | Parameters<
                ProviderAdapter.ProviderAdapterV2SessionRuntime["interruptTurn"]
              >[0]["providerTurnId"]
            | undefined;
          let interruptedTriggered = false;
          const cancelEventsFiber = yield* Effect.forkChild(
            collectUntilTerminal(runtime, (event) =>
              Effect.gen(function* () {
                if (event.type === "provider_turn.updated") {
                  capturedTurnId = event.providerTurn.id;
                }
                if (
                  event.type === "message.updated" &&
                  event.message.streaming &&
                  !interruptedTriggered &&
                  capturedTurnId !== undefined
                ) {
                  interruptedTriggered = true;
                  yield* runtime.interruptTurn({
                    providerThread,
                    providerTurnId: capturedTurnId,
                  });
                }
              }),
            ),
          );
          yield* runtime.startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              model: "gemini-3.1-flash-lite",
              text: "Cancel me mid-stream",
              runId: RunId.make("run:cancel-1"),
              attemptId: RunAttemptId.make("attempt:cancel-1"),
              runOrdinal: 1,
            }),
          );
          yield* Effect.promise(() => streamStarted);
          const cancelEvents = yield* Fiber.join(cancelEventsFiber);
          const cancelTerminal = cancelEvents.find((e) => e.type === "turn.terminal");
          expect(cancelTerminal?.type === "turn.terminal" && cancelTerminal.status).toBe(
            "interrupted",
          );
          expect(streamDispatches).toBe(1);

          const snapAfterCancel = yield* accounting.snapshot({ scope: "application" });
          expect(snapAfterCancel.unresolvedRequestCount).toBe(1);
          expect(snapAfterCancel.unresolvedHoldMicroUsd).toBeGreaterThan(0);
          expect(snapAfterCancel.activeConcurrentRequests).toBe(0);

          // 2. Incomplete stream without finishReason -> unresolved_hold, failed terminal, zero retries.
          const incompleteFiber = yield* Effect.forkChild(collectUntilTerminal(runtime));
          yield* runtime.startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              model: "gemini-3.1-flash-lite",
              text: "Stream cuts off",
              runId: RunId.make("run:incomplete-2"),
              attemptId: RunAttemptId.make("attempt:incomplete-2"),
              runOrdinal: 2,
            }),
          );
          const incompleteEvents = yield* Fiber.join(incompleteFiber);
          const incompleteTerminal = incompleteEvents.find((e) => e.type === "turn.terminal");
          expect(incompleteTerminal?.type === "turn.terminal" && incompleteTerminal.status).toBe(
            "failed",
          );
          expect(streamDispatches).toBe(2);

          const snapAfterIncomplete = yield* accounting.snapshot({ scope: "application" });
          expect(snapAfterIncomplete.unresolvedRequestCount).toBe(2);
          expect(snapAfterIncomplete.unresolvedHoldMicroUsd).toBeGreaterThan(
            snapAfterCancel.unresolvedHoldMicroUsd,
          );
          expect(snapAfterIncomplete.activeConcurrentRequests).toBe(0);
        }).pipe(Effect.provide(layer), Effect.provideService(GeminiTestTransport, transport));
      }),
  );

  effectIt.effect(
    "never marks the provider authenticated when all countTokens verification probes return 404",
    () =>
      Effect.gen(function* () {
        let probeCalls = 0;
        const transport: GeminiTestTransportService = {
          getAccessToken: () => "ya29.all-404-secret-token",
          fetch: async () => {
            probeCalls += 1;
            return new Response(
              JSON.stringify({
                error: {
                  message:
                    "Project 'missing-gcp-proj-404' not found (Bearer ya29.all-404-secret-token)",
                },
              }),
              { status: 404 },
            );
          },
        };

        const settingsLayer = makeSettingsLayer({
          ...DEFAULT_SERVER_SETTINGS,
          geminiApiBudget: {
            monthlySpendLimitMicroUsd: 5_000_000,
            billingPeriodAnchorDay: 1,
            maxConcurrentRequests: 2,
            maxOutputTokens: 2_048,
          },
        });
        const accountingLayer = Layer.mergeAll(
          GeminiAccountingServer.layerLive.pipe(
            Layer.provide(settingsLayer),
            Layer.provide(Sqlite.layerMemory),
            Layer.provide(NodeCrypto.layer),
          ),
          Layer.mergeAll(
            TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
            NodeCrypto.layer,
          ),
        );

        const result = yield* Effect.gen(function* () {
          const instance = yield* GeminiDriver.create({
            instanceId: ProviderInstanceId.make("gemini-all-404"),
            displayName: undefined,
            enabled: true,
            environment: [],
            config: { enabled: true, authMode: "adc", gcpProjectId: "missing-gcp-proj-404" },
          });
          const snap = yield* instance.snapshot.refresh;
          expect(instance.auth).toBeDefined();
          const authStart = yield* instance.auth!.start("owner-all-404").pipe(Effect.result);
          return { snap, authStart };
        }).pipe(
          Effect.provide(accountingLayer),
          Effect.provideService(GeminiTestTransport, transport),
        );

        expect(probeCalls).toBeGreaterThanOrEqual(2);
        expect(result.snap.status).toBe("error");
        expect(result.snap.auth.status).not.toBe("authenticated");
        expect(result.snap.auth.status).toBe("unknown");
        expect(result.snap.models).toEqual([]);
        expect(result.snap.usageLimits).toBeUndefined();
        expect(result.snap.message).toContain("404");
        expect(result.snap.message).not.toContain("all-404-secret-token");
        expect(result.authStart._tag).toBe("Failure");
      }),
  );

  effectIt.effect(
    "releases unsent reservation without stranding concurrency or funds when cancelled at the reserve-to-dispatch boundary",
    () =>
      Effect.gen(function* () {
        let streamDispatches = 0;
        const transport: GeminiTestTransportService = {
          getAccessToken: () => "ya29.boundary-token",
          fetch: async (input) => {
            const url = String(input);
            if (url.endsWith(":countTokens")) {
              return new Response(JSON.stringify({ totalTokens: 100 }), { status: 200 });
            }
            if (url.includes(":streamGenerateContent?alt=sse")) {
              streamDispatches += 1;
              return new Response(
                makeSseStream([
                  {
                    responseId: `resp_after_boundary_${streamDispatches}`,
                    candidates: [
                      {
                        content: { role: "model", parts: [{ text: "Recovered cleanly." }] },
                        finishReason: "STOP",
                      },
                    ],
                    usageMetadata: {
                      promptTokenCount: 100,
                      candidatesTokenCount: 20,
                      thoughtsTokenCount: 0,
                    },
                  },
                ]),
                { status: 200, headers: { "Content-Type": "text/event-stream" } },
              );
            }
            return new Response("not found", { status: 404 });
          },
        };

        const settingsLayer = makeSettingsLayer({
          ...DEFAULT_SERVER_SETTINGS,
          geminiApiBudget: {
            monthlySpendLimitMicroUsd: 5_000_000,
            billingPeriodAnchorDay: 1,
            maxConcurrentRequests: 1,
            maxOutputTokens: 1_024,
          },
        });
        const baseLayer = Layer.mergeAll(
          Sqlite.layerMemory,
          settingsLayer,
          NodeCrypto.layer,
          NodeServices.layer,
          Layer.mergeAll(
            TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
            NodeCrypto.layer,
          ),
        );
        const realAccountingLayer = GeminiAccountingServer.layerLive.pipe(
          Layer.provideMerge(baseLayer),
        );

        yield* Effect.gen(function* () {
          const realAccounting = yield* GeminiAccountingServer.GeminiAccounting;
          const gateRef = yield* Ref.make<{
            readonly reserved: Deferred.Deferred<void>;
            readonly release: Deferred.Deferred<void>;
          } | null>(null);

          const wrappedAccounting: GeminiAccountingServer.GeminiAccountingService = {
            ...realAccounting,
            reserve: (request) =>
              Effect.gen(function* () {
                const reservation = yield* realAccounting.reserve(request);
                const gate = yield* Ref.get(gateRef);
                if (gate) {
                  yield* Deferred.succeed(gate.reserved, undefined);
                  yield* Deferred.await(gate.release);
                }
                return reservation;
              }),
          };

          const instanceId = ProviderInstanceId.make("gemini-boundary");
          const threadId = ThreadId.make("thread:gemini-boundary");

          const instance = yield* GeminiDriver.create({
            instanceId,
            displayName: undefined,
            enabled: true,
            environment: [],
            config: { enabled: true, authMode: "adc", gcpProjectId: "boundary-proj-1" },
          }).pipe(
            Effect.provideService(GeminiAccountingServer.GeminiAccounting, wrappedAccounting),
          );

          // 1. Interrupt via interruptTurn right after reserve commits, before dispatch starts.
          const runtime = yield* instance.orchestrationAdapter.openSession({
            providerSessionId: ProviderSessionId.make("sess:gemini-boundary-1"),
            threadId,
            modelSelection: { instanceId, model: "gemini-3.1-flash-lite" },
            runtimePolicy: {
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });
          const providerThread = yield* runtime.ensureThread({
            threadId,
            modelSelection: { instanceId, model: "gemini-3.1-flash-lite" },
            runtimePolicy: {
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });

          const gate1 = {
            reserved: yield* Deferred.make<void>(),
            release: yield* Deferred.make<void>(),
          };
          yield* Ref.set(gateRef, gate1);

          const turnIdDeferred =
            yield* Deferred.make<
              Parameters<
                ProviderAdapter.ProviderAdapterV2SessionRuntime["interruptTurn"]
              >[0]["providerTurnId"]
            >();
          const turn1EventsFiber = yield* Effect.forkChild(
            collectUntilTerminal(runtime, (event) =>
              event.type === "provider_turn.updated"
                ? Deferred.succeed(turnIdDeferred, event.providerTurn.id).pipe(Effect.asVoid)
                : Effect.void,
            ),
          );

          yield* runtime.startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              model: "gemini-3.1-flash-lite",
              text: "Cancel right after reserve",
              runId: RunId.make("run:boundary-1"),
              attemptId: RunAttemptId.make("attempt:boundary-1"),
              runOrdinal: 1,
            }),
          );

          yield* Deferred.await(gate1.reserved);
          const reservedSnap = yield* realAccounting.snapshot({ scope: "application" });
          expect(reservedSnap.activeConcurrentRequests).toBe(1);
          expect(reservedSnap.activeReservedMicroUsd).toBeGreaterThan(0);

          const capturedTurnId = yield* Deferred.await(turnIdDeferred);
          yield* runtime.interruptTurn({ providerThread, providerTurnId: capturedTurnId });
          yield* Effect.yieldNow;
          yield* Deferred.succeed(gate1.release, undefined);

          const turn1Events = yield* Fiber.join(turn1EventsFiber);
          const turn1Terminal = turn1Events.find((e) => e.type === "turn.terminal");
          expect(turn1Terminal?.type === "turn.terminal" && turn1Terminal.status).toBe(
            "interrupted",
          );
          expect(streamDispatches).toBe(0);

          const snapAfterBoundaryInterrupt = yield* realAccounting.snapshot({
            scope: "application",
          });
          expect(snapAfterBoundaryInterrupt.activeConcurrentRequests).toBe(0);
          expect(snapAfterBoundaryInterrupt.activeReservedMicroUsd).toBe(0);
          expect(snapAfterBoundaryInterrupt.unresolvedHoldMicroUsd).toBe(0);
          expect(snapAfterBoundaryInterrupt.unresolvedRequestCount).toBe(0);
          expect(snapAfterBoundaryInterrupt.settledSpendMicroUsd).toBe(0);

          // 2. Direct fiber interruption via session Scope.close right after reserve commits.
          const session2Scope = yield* Scope.make();
          const runtime2 = yield* instance.orchestrationAdapter
            .openSession({
              providerSessionId: ProviderSessionId.make("sess:gemini-boundary-2"),
              threadId: ThreadId.make("thread:gemini-boundary-2"),
              modelSelection: { instanceId, model: "gemini-3.1-flash-lite" },
              runtimePolicy: {
                runtimeMode: "approval-required",
                interactionMode: "default",
                cwd: "/workspace",
              },
            })
            .pipe(Scope.provide(session2Scope));
          const providerThread2 = yield* runtime2.ensureThread({
            threadId: ThreadId.make("thread:gemini-boundary-2"),
            modelSelection: { instanceId, model: "gemini-3.1-flash-lite" },
            runtimePolicy: {
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });

          const gate2 = {
            reserved: yield* Deferred.make<void>(),
            release: yield* Deferred.make<void>(),
          };
          yield* Ref.set(gateRef, gate2);

          yield* runtime2.startTurn(
            makeTurnInput({
              threadId: ThreadId.make("thread:gemini-boundary-2"),
              providerThread: providerThread2,
              instanceId,
              model: "gemini-3.1-flash-lite",
              text: "Close session right after reserve",
              runId: RunId.make("run:boundary-2"),
              attemptId: RunAttemptId.make("attempt:boundary-2"),
              runOrdinal: 1,
            }),
          );

          yield* Deferred.await(gate2.reserved);
          const closeFiber = yield* Effect.forkChild(Scope.close(session2Scope, Exit.void));
          yield* Effect.yieldNow;
          yield* Deferred.succeed(gate2.release, undefined);
          yield* Fiber.join(closeFiber);

          expect(streamDispatches).toBe(0);
          const snapAfterScopeClose = yield* realAccounting.snapshot({ scope: "application" });
          expect(snapAfterScopeClose.activeConcurrentRequests).toBe(0);
          expect(snapAfterScopeClose.activeReservedMicroUsd).toBe(0);
          expect(snapAfterScopeClose.unresolvedHoldMicroUsd).toBe(0);
          expect(snapAfterScopeClose.unresolvedRequestCount).toBe(0);

          // 3. With maxConcurrentRequests: 1, a follow-up turn succeeds immediately (slot not stranded).
          yield* Ref.set(gateRef, null);
          const recoveryFiber = yield* Effect.forkChild(collectUntilTerminal(runtime));
          yield* runtime.startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              model: "gemini-3.1-flash-lite",
              text: "Proceed now",
              runId: RunId.make("run:boundary-3"),
              attemptId: RunAttemptId.make("attempt:boundary-3"),
              runOrdinal: 2,
            }),
          );
          const recoveryEvents = yield* Fiber.join(recoveryFiber);
          const recoveryTerminal = recoveryEvents.find((e) => e.type === "turn.terminal");
          expect(recoveryTerminal?.type === "turn.terminal" && recoveryTerminal.status).toBe(
            "completed",
          );
          expect(streamDispatches).toBe(1);
        }).pipe(
          Effect.provide(realAccountingLayer),
          Effect.provideService(GeminiTestTransport, transport),
        );
      }),
  );

  effectIt.live(
    "fails unsuccessful terminal finishReasons and malformed tool calls before history or tool execution independently of spend settlement",
    () =>
      Effect.gen(function* () {
        const fakeMcp = yield* startFakeMcpServer(
          (name, args) => `executed ${name} on ${String(args.path ?? "")}`,
        );
        const streamRequests: Array<Record<string, unknown>> = [];
        let streamCall = 0;

        const transport: GeminiTestTransportService = {
          getAccessToken: () => "ya29.finish-reason-token",
          fetch: async (input, init) => {
            const url = String(input);
            const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
            if (url.endsWith(":countTokens")) {
              return new Response(JSON.stringify({ totalTokens: 120 }), { status: 200 });
            }
            if (url.includes(":streamGenerateContent?alt=sse")) {
              streamCall += 1;
              streamRequests.push(parsed);
              if (streamCall === 1) {
                // MALFORMED_FUNCTION_CALL with valid usageMetadata and a read-only tool call.
                return new Response(
                  makeSseStream([
                    {
                      responseId: "resp_malformed_with_usage",
                      candidates: [
                        {
                          content: {
                            role: "model",
                            parts: [
                              { text: "Attempting call..." },
                              {
                                functionCall: {
                                  id: "fc_malformed_1",
                                  name: "ec_ws_read",
                                  args: { path: "README.md" },
                                },
                              },
                            ],
                          },
                          finishReason: "MALFORMED_FUNCTION_CALL",
                        },
                      ],
                      usageMetadata: {
                        promptTokenCount: 120,
                        candidatesTokenCount: 24,
                        thoughtsTokenCount: 6,
                      },
                    },
                  ]),
                  { status: 200, headers: { "Content-Type": "text/event-stream" } },
                );
              }
              if (streamCall === 2) {
                // MALFORMED_FUNCTION_CALL without usageMetadata -> unresolved_hold AND still fails.
                return new Response(
                  makeSseStream([
                    {
                      responseId: "resp_malformed_no_usage",
                      candidates: [
                        {
                          content: {
                            role: "model",
                            parts: [
                              {
                                functionCall: {
                                  id: "fc_malformed_2",
                                  name: "ec_ws_read",
                                  args: { path: "README.md" },
                                },
                              },
                            ],
                          },
                          finishReason: "MALFORMED_FUNCTION_CALL",
                        },
                      ],
                    },
                  ]),
                  { status: 200, headers: { "Content-Type": "text/event-stream" } },
                );
              }
              if (streamCall === 3) {
                // MAX_TOKENS with a functionCall and valid usage -> fails without executing tool.
                return new Response(
                  makeSseStream([
                    {
                      responseId: "resp_max_tokens",
                      candidates: [
                        {
                          content: {
                            role: "model",
                            parts: [
                              { text: "Truncated..." },
                              {
                                functionCall: {
                                  id: "fc_truncated",
                                  name: "ec_ws_read",
                                  args: { path: "README.md" },
                                },
                              },
                            ],
                          },
                          finishReason: "MAX_TOKENS",
                        },
                      ],
                      usageMetadata: {
                        promptTokenCount: 120,
                        candidatesTokenCount: 64,
                        thoughtsTokenCount: 0,
                      },
                    },
                  ]),
                  { status: 200, headers: { "Content-Type": "text/event-stream" } },
                );
              }
              if (streamCall === 4) {
                // STOP with a malformed functionCall payload (non-object args) alongside a valid call.
                return new Response(
                  makeSseStream([
                    {
                      responseId: "resp_bad_call_args",
                      candidates: [
                        {
                          content: {
                            role: "model",
                            parts: [
                              {
                                functionCall: {
                                  id: "fc_ok_sibling",
                                  name: "ec_ws_read",
                                  args: { path: "README.md" },
                                },
                              },
                              {
                                functionCall: {
                                  id: "fc_broken_args",
                                  name: "ec_ws_read",
                                  args: "not-an-object",
                                },
                              },
                            ],
                          },
                          finishReason: "STOP",
                        },
                      ],
                      usageMetadata: {
                        promptTokenCount: 120,
                        candidatesTokenCount: 20,
                        thoughtsTokenCount: 0,
                      },
                    },
                  ]),
                  { status: 200, headers: { "Content-Type": "text/event-stream" } },
                );
              }
              if (streamCall === 5) {
                // Valid STOP with complete authorized read tool call.
                return new Response(
                  makeSseStream([
                    {
                      responseId: "resp_valid_tool_round_1",
                      candidates: [
                        {
                          content: {
                            role: "model",
                            parts: [
                              {
                                functionCall: {
                                  id: "fc_valid_read",
                                  name: "ec_ws_read",
                                  args: { path: "README.md" },
                                },
                              },
                            ],
                          },
                          finishReason: "STOP",
                        },
                      ],
                      usageMetadata: {
                        promptTokenCount: 120,
                        candidatesTokenCount: 18,
                        thoughtsTokenCount: 0,
                      },
                    },
                  ]),
                  { status: 200, headers: { "Content-Type": "text/event-stream" } },
                );
              }
              // Valid STOP completion after tool response.
              return new Response(
                makeSseStream([
                  {
                    responseId: "resp_valid_tool_round_2",
                    candidates: [
                      {
                        content: {
                          role: "model",
                          parts: [{ text: "Read README.md cleanly." }],
                        },
                        finishReason: "STOP",
                      },
                    ],
                    usageMetadata: {
                      promptTokenCount: 160,
                      candidatesTokenCount: 15,
                      thoughtsTokenCount: 0,
                    },
                  },
                ]),
                { status: 200, headers: { "Content-Type": "text/event-stream" } },
              );
            }
            return new Response("not found", { status: 404 });
          },
        };

        const settingsLayer = makeSettingsLayer({
          ...DEFAULT_SERVER_SETTINGS,
          geminiApiBudget: {
            monthlySpendLimitMicroUsd: 5_000_000,
            billingPeriodAnchorDay: 1,
            maxConcurrentRequests: 2,
            maxOutputTokens: 2_048,
          },
        });
        const baseLayer = Layer.mergeAll(
          Sqlite.layerMemory,
          settingsLayer,
          NodeCrypto.layer,
          NodeServices.layer,
          McpProviderSessions.layer,
          Layer.mergeAll(
            TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
            NodeCrypto.layer,
          ),
        );
        const layer = GeminiAccountingServer.layerLive.pipe(Layer.provideMerge(baseLayer));

        yield* Effect.gen(function* () {
          const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
          const accounting = yield* GeminiAccountingServer.GeminiAccounting;
          const instanceId = ProviderInstanceId.make("gemini-finish");
          const threadId = ThreadId.make("thread:gemini-finish");

          yield* mcpSessions.set({
            environmentId: EnvironmentId.make("env-local"),
            threadId,
            providerInstanceId: instanceId,
            providerSessionId: ProviderSessionId.make("sess:gemini-finish"),
            endpoint: fakeMcp.url,
            authorizationHeader: "Bearer ec-mcp-finish-secret",
            browserToolsAvailable: false,
          });

          const instance = yield* GeminiDriver.create({
            instanceId,
            displayName: undefined,
            enabled: true,
            environment: [],
            config: { enabled: true, authMode: "adc", gcpProjectId: "finish-proj-1" },
          });
          const runtime = yield* instance.orchestrationAdapter.openSession({
            providerSessionId: ProviderSessionId.make("sess:gemini-finish"),
            threadId,
            modelSelection: { instanceId, model: "gemini-3.5-flash" },
            runtimePolicy: {
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });
          const providerThread = yield* runtime.ensureThread({
            threadId,
            modelSelection: { instanceId, model: "gemini-3.5-flash" },
            runtimePolicy: {
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });

          // 1. MALFORMED_FUNCTION_CALL with usage: settles spend, fails turn, zero tool calls, no history commit.
          const t1Fiber = yield* Effect.forkChild(collectUntilTerminal(runtime));
          yield* runtime.startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              model: "gemini-3.5-flash",
              text: "Turn 1 malformed",
              runId: RunId.make("run:finish-1"),
              attemptId: RunAttemptId.make("attempt:finish-1"),
              runOrdinal: 1,
            }),
          );
          const t1Events = yield* Fiber.join(t1Fiber);
          const t1Terminal = t1Events.find((e) => e.type === "turn.terminal");
          expect(t1Terminal?.type === "turn.terminal" && t1Terminal.status).toBe("failed");
          expect(
            t1Terminal?.type === "turn.terminal" &&
              t1Terminal.status === "failed" &&
              t1Terminal.failure.message,
          ).toContain("MALFORMED_FUNCTION_CALL");
          expect(fakeMcp.toolCalls).toEqual([]);

          const snap1 = yield* accounting.snapshot({ scope: "application" });
          expect(snap1.settledSpendMicroUsd).toBeGreaterThan(0);
          expect(snap1.unresolvedRequestCount).toBe(0);
          expect(snap1.activeConcurrentRequests).toBe(0);

          // 2. MALFORMED_FUNCTION_CALL without usage: records unresolved_hold AND fails before tools/history.
          const t2Fiber = yield* Effect.forkChild(collectUntilTerminal(runtime));
          yield* runtime.startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              model: "gemini-3.5-flash",
              text: "Turn 2 malformed no usage",
              runId: RunId.make("run:finish-2"),
              attemptId: RunAttemptId.make("attempt:finish-2"),
              runOrdinal: 2,
            }),
          );
          const t2Events = yield* Fiber.join(t2Fiber);
          const t2Terminal = t2Events.find((e) => e.type === "turn.terminal");
          expect(t2Terminal?.type === "turn.terminal" && t2Terminal.status).toBe("failed");
          expect(fakeMcp.toolCalls).toEqual([]);

          const snap2 = yield* accounting.snapshot({ scope: "application" });
          expect(snap2.unresolvedRequestCount).toBe(1);
          expect(snap2.unresolvedHoldMicroUsd).toBeGreaterThan(0);
          expect(snap2.activeConcurrentRequests).toBe(0);

          // 3. MAX_TOKENS with a functionCall: settles spend, fails turn, zero tool calls.
          const t3Fiber = yield* Effect.forkChild(collectUntilTerminal(runtime));
          yield* runtime.startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              model: "gemini-3.5-flash",
              text: "Turn 3 max tokens",
              runId: RunId.make("run:finish-3"),
              attemptId: RunAttemptId.make("attempt:finish-3"),
              runOrdinal: 3,
            }),
          );
          const t3Events = yield* Fiber.join(t3Fiber);
          const t3Terminal = t3Events.find((e) => e.type === "turn.terminal");
          expect(t3Terminal?.type === "turn.terminal" && t3Terminal.status).toBe("failed");
          expect(
            t3Terminal?.type === "turn.terminal" &&
              t3Terminal.status === "failed" &&
              t3Terminal.failure.message,
          ).toContain("MAX_TOKENS");
          expect(fakeMcp.toolCalls).toEqual([]);

          const snap3 = yield* accounting.snapshot({ scope: "application" });
          expect(snap3.settledSpendMicroUsd).toBeGreaterThan(snap1.settledSpendMicroUsd);
          expect(snap3.activeConcurrentRequests).toBe(0);

          // 4. STOP with malformed functionCall args: fails whole batch before executing any tool.
          const t4Fiber = yield* Effect.forkChild(collectUntilTerminal(runtime));
          yield* runtime.startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              model: "gemini-3.5-flash",
              text: "Turn 4 malformed call args",
              runId: RunId.make("run:finish-4"),
              attemptId: RunAttemptId.make("attempt:finish-4"),
              runOrdinal: 4,
            }),
          );
          const t4Events = yield* Fiber.join(t4Fiber);
          const t4Terminal = t4Events.find((e) => e.type === "turn.terminal");
          expect(t4Terminal?.type === "turn.terminal" && t4Terminal.status).toBe("failed");
          expect(fakeMcp.toolCalls).toEqual([]);

          // 5. Valid STOP completion + complete authorized tool call: history has ZERO leaked turns from 1-4.
          const t5Fiber = yield* Effect.forkChild(collectUntilTerminal(runtime));
          yield* runtime.startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              model: "gemini-3.5-flash",
              text: "Turn 5 clean read",
              runId: RunId.make("run:finish-5"),
              attemptId: RunAttemptId.make("attempt:finish-5"),
              runOrdinal: 5,
            }),
          );
          const t5Events = yield* Fiber.join(t5Fiber);
          const t5Terminal = t5Events.find((e) => e.type === "turn.terminal");
          expect(t5Terminal?.type === "turn.terminal" && t5Terminal.status).toBe("completed");
          expect(fakeMcp.toolCalls).toEqual([{ name: "ec_ws_read", args: { path: "README.md" } }]);

          // Stream request #5 must contain ONLY Turn 5's user message (no leaked history from failed turns 1-4).
          expect(streamRequests[4]?.contents).toEqual([
            { role: "user", parts: [{ text: "Turn 5 clean read" }] },
          ]);
        }).pipe(Effect.provide(layer), Effect.provideService(GeminiTestTransport, transport));
      }),
  );

  effectIt.effect(
    "releases unsent reservation when cancelled or failing during deferred generation credential acquisition, while preserving holds after dispatch",
    () =>
      Effect.gen(function* () {
        let streamDispatches = 0;
        let tokenSeq = 0;
        let pendingTurnAuthMode: "normal" | "defer_abortable" | "defer_uncooperative" | "fail" =
          "normal";
        let nextGetAccessTokenMode: "normal" | "defer_abortable" | "defer_uncooperative" | "fail" =
          "normal";

        let resolveGenAuth1Started!: () => void;
        const genAuth1Started = new Promise<void>((resolve) => {
          resolveGenAuth1Started = resolve;
        });

        let resolveGenAuth2Started!: () => void;
        const genAuth2Started = new Promise<void>((resolve) => {
          resolveGenAuth2Started = resolve;
        });
        let resolveGenAuth2Token!: (token: string) => void;
        const genAuth2Deferred = new Promise<string>((resolve) => {
          resolveGenAuth2Token = resolve;
        });

        const transport: GeminiTestTransportService = {
          getAccessToken: ({ signal }) => {
            tokenSeq += 1;
            if (signal !== undefined && nextGetAccessTokenMode !== "normal") {
              const mode = nextGetAccessTokenMode;
              nextGetAccessTokenMode = "normal";
              if (mode === "defer_abortable") {
                return new Promise<string>((resolve, reject) => {
                  resolveGenAuth1Started();
                  if (signal.aborted) {
                    reject(new DOMException("Aborted", "AbortError"));
                    return;
                  }
                  signal.addEventListener(
                    "abort",
                    () => reject(new DOMException("Aborted", "AbortError")),
                    { once: true },
                  );
                  void resolve;
                });
              }
              if (mode === "defer_uncooperative") {
                resolveGenAuth2Started();
                return genAuth2Deferred;
              }
              if (mode === "fail") {
                return Promise.reject(new Error("ADC token refresh failed before dispatch"));
              }
            }
            return `ya29.deferred-adc-token-${tokenSeq}`;
          },
          fetch: async (input) => {
            const url = String(input);
            if (url.endsWith(":countTokens")) {
              return new Response(JSON.stringify({ totalTokens: 100 }), { status: 200 });
            }
            if (url.includes(":streamGenerateContent?alt=sse")) {
              streamDispatches += 1;
              // Sent incomplete stream (no finishReason) -> must preserve conservative hold.
              return new Response(
                makeSseStream([
                  {
                    responseId: `resp_sent_incomplete_${streamDispatches}`,
                    candidates: [{ content: { role: "model", parts: [{ text: "Cut off" }] } }],
                  },
                ]),
                { status: 200, headers: { "Content-Type": "text/event-stream" } },
              );
            }
            return new Response("not found", { status: 404 });
          },
        };

        const settingsLayer = makeSettingsLayer({
          ...DEFAULT_SERVER_SETTINGS,
          geminiApiBudget: {
            monthlySpendLimitMicroUsd: 5_000_000,
            billingPeriodAnchorDay: 1,
            maxConcurrentRequests: 1,
            maxOutputTokens: 1_024,
          },
        });
        const baseLayer = Layer.mergeAll(
          Sqlite.layerMemory,
          settingsLayer,
          NodeCrypto.layer,
          NodeServices.layer,
          Layer.mergeAll(
            TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
            NodeCrypto.layer,
          ),
        );
        const layer = GeminiAccountingServer.layerLive.pipe(Layer.provideMerge(baseLayer));

        yield* Effect.gen(function* () {
          const accounting = yield* GeminiAccountingServer.GeminiAccounting;
          const wrappedAccounting: GeminiAccountingServer.GeminiAccountingService = {
            ...accounting,
            reserve: (request) =>
              Effect.gen(function* () {
                const reservation = yield* accounting.reserve(request);
                // Arm generation ADC behavior strictly after reserve commits.
                if (pendingTurnAuthMode !== "normal") {
                  nextGetAccessTokenMode = pendingTurnAuthMode;
                  pendingTurnAuthMode = "normal";
                }
                return reservation;
              }),
          };
          const instanceId = ProviderInstanceId.make("gemini-pre-send");
          const threadId = ThreadId.make("thread:gemini-pre-send");

          const instance = yield* GeminiDriver.create({
            instanceId,
            displayName: undefined,
            enabled: true,
            environment: [],
            config: { enabled: true, authMode: "adc", gcpProjectId: "presend-proj-1" },
          }).pipe(
            Effect.provideService(GeminiAccountingServer.GeminiAccounting, wrappedAccounting),
          );
          // Complete initial driver verification probes before testing turn credential timing.
          yield* instance.snapshot.refresh;

          const runtime = yield* instance.orchestrationAdapter.openSession({
            providerSessionId: ProviderSessionId.make("sess:gemini-pre-send-1"),
            threadId,
            modelSelection: { instanceId, model: "gemini-3.1-flash-lite" },
            runtimePolicy: {
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });
          const providerThread = yield* runtime.ensureThread({
            threadId,
            modelSelection: { instanceId, model: "gemini-3.1-flash-lite" },
            runtimePolicy: {
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });

          // 1. Cancel via interruptTurn while generation ADC is pending after reserve.
          pendingTurnAuthMode = "defer_abortable";
          const turn1IdDeferred =
            yield* Deferred.make<
              Parameters<
                ProviderAdapter.ProviderAdapterV2SessionRuntime["interruptTurn"]
              >[0]["providerTurnId"]
            >();
          const turn1Fiber = yield* Effect.forkChild(
            collectUntilTerminal(runtime, (event) =>
              event.type === "provider_turn.updated"
                ? Deferred.succeed(turn1IdDeferred, event.providerTurn.id).pipe(Effect.asVoid)
                : Effect.void,
            ),
          );
          yield* runtime.startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              model: "gemini-3.1-flash-lite",
              text: "Cancel during generation ADC",
              runId: RunId.make("run:presend-1"),
              attemptId: RunAttemptId.make("attempt:presend-1"),
              runOrdinal: 1,
            }),
          );

          yield* Effect.promise(() => genAuth1Started);
          const snapDuringAuth1 = yield* accounting.snapshot({ scope: "application" });
          expect(snapDuringAuth1.activeConcurrentRequests).toBe(1);
          expect(snapDuringAuth1.activeReservedMicroUsd).toBeGreaterThan(0);
          expect(streamDispatches).toBe(0);

          const turn1Id = yield* Deferred.await(turn1IdDeferred);
          yield* runtime.interruptTurn({ providerThread, providerTurnId: turn1Id });
          const turn1Events = yield* Fiber.join(turn1Fiber);
          const turn1Terminal = turn1Events.find((e) => e.type === "turn.terminal");
          expect(turn1Terminal?.type === "turn.terminal" && turn1Terminal.status).toBe(
            "interrupted",
          );
          expect(streamDispatches).toBe(0);

          const snapAfterAuth1Cancel = yield* accounting.snapshot({ scope: "application" });
          expect(snapAfterAuth1Cancel.activeConcurrentRequests).toBe(0);
          expect(snapAfterAuth1Cancel.activeReservedMicroUsd).toBe(0);
          expect(snapAfterAuth1Cancel.unresolvedHoldMicroUsd).toBe(0);
          expect(snapAfterAuth1Cancel.unresolvedRequestCount).toBe(0);
          expect(snapAfterAuth1Cancel.settledSpendMicroUsd).toBe(0);

          // 2. Close session during non-abort-aware deferred generation ADC; late resolution must never dispatch.
          const session2Scope = yield* Scope.make();
          const runtime2 = yield* instance.orchestrationAdapter
            .openSession({
              providerSessionId: ProviderSessionId.make("sess:gemini-pre-send-2"),
              threadId: ThreadId.make("thread:gemini-pre-send-2"),
              modelSelection: { instanceId, model: "gemini-3.1-flash-lite" },
              runtimePolicy: {
                runtimeMode: "approval-required",
                interactionMode: "default",
                cwd: "/workspace",
              },
            })
            .pipe(Scope.provide(session2Scope));
          const providerThread2 = yield* runtime2.ensureThread({
            threadId: ThreadId.make("thread:gemini-pre-send-2"),
            modelSelection: { instanceId, model: "gemini-3.1-flash-lite" },
            runtimePolicy: {
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });

          pendingTurnAuthMode = "defer_uncooperative";
          yield* runtime2.startTurn(
            makeTurnInput({
              threadId: ThreadId.make("thread:gemini-pre-send-2"),
              providerThread: providerThread2,
              instanceId,
              model: "gemini-3.1-flash-lite",
              text: "Close session during uncooperative generation ADC",
              runId: RunId.make("run:presend-2"),
              attemptId: RunAttemptId.make("attempt:presend-2"),
              runOrdinal: 1,
            }),
          );

          yield* Effect.promise(() => genAuth2Started);
          const snapDuringAuth2 = yield* accounting.snapshot({ scope: "application" });
          expect(snapDuringAuth2.activeConcurrentRequests).toBe(1);
          expect(streamDispatches).toBe(0);

          yield* Scope.close(session2Scope, Exit.void);
          // Resolve the orphaned ADC promise after cancellation and drain microtasks.
          resolveGenAuth2Token("ya29.late-token-must-not-dispatch");
          yield* Effect.promise(() => Promise.resolve());
          yield* Effect.yieldNow;

          expect(streamDispatches).toBe(0);
          const snapAfterAuth2Close = yield* accounting.snapshot({ scope: "application" });
          expect(snapAfterAuth2Close.activeConcurrentRequests).toBe(0);
          expect(snapAfterAuth2Close.activeReservedMicroUsd).toBe(0);
          expect(snapAfterAuth2Close.unresolvedHoldMicroUsd).toBe(0);
          expect(snapAfterAuth2Close.unresolvedRequestCount).toBe(0);
          expect(snapAfterAuth2Close.settledSpendMicroUsd).toBe(0);

          // 3. Pre-send ADC failure releases unsent funds and slot without holding.
          pendingTurnAuthMode = "fail";
          const turn3Fiber = yield* Effect.forkChild(collectUntilTerminal(runtime));
          yield* runtime.startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              model: "gemini-3.1-flash-lite",
              text: "Fail during generation ADC",
              runId: RunId.make("run:presend-3"),
              attemptId: RunAttemptId.make("attempt:presend-3"),
              runOrdinal: 2,
            }),
          );
          const turn3Events = yield* Fiber.join(turn3Fiber);
          const turn3Terminal = turn3Events.find((e) => e.type === "turn.terminal");
          expect(turn3Terminal?.type === "turn.terminal" && turn3Terminal.status).toBe("failed");
          expect(
            turn3Terminal?.type === "turn.terminal" &&
              turn3Terminal.status === "failed" &&
              turn3Terminal.failure.code,
          ).toBe("adc_unavailable");
          expect(streamDispatches).toBe(0);

          const snapAfterAuth3Fail = yield* accounting.snapshot({ scope: "application" });
          expect(snapAfterAuth3Fail.activeConcurrentRequests).toBe(0);
          expect(snapAfterAuth3Fail.activeReservedMicroUsd).toBe(0);
          expect(snapAfterAuth3Fail.unresolvedHoldMicroUsd).toBe(0);
          expect(snapAfterAuth3Fail.unresolvedRequestCount).toBe(0);

          // 4. Sent incomplete generation still records a conservative hold (and slot is free).
          const turn4Fiber = yield* Effect.forkChild(collectUntilTerminal(runtime));
          yield* runtime.startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              model: "gemini-3.1-flash-lite",
              text: "Sent but incomplete stream",
              runId: RunId.make("run:presend-4"),
              attemptId: RunAttemptId.make("attempt:presend-4"),
              runOrdinal: 3,
            }),
          );
          const turn4Events = yield* Fiber.join(turn4Fiber);
          const turn4Terminal = turn4Events.find((e) => e.type === "turn.terminal");
          expect(turn4Terminal?.type === "turn.terminal" && turn4Terminal.status).toBe("failed");
          expect(streamDispatches).toBe(1);

          const snapAfterSentIncomplete = yield* accounting.snapshot({ scope: "application" });
          expect(snapAfterSentIncomplete.activeConcurrentRequests).toBe(0);
          expect(snapAfterSentIncomplete.activeReservedMicroUsd).toBe(0);
          expect(snapAfterSentIncomplete.unresolvedRequestCount).toBe(1);
          expect(snapAfterSentIncomplete.unresolvedHoldMicroUsd).toBeGreaterThan(0);
        }).pipe(Effect.provide(layer), Effect.provideService(GeminiTestTransport, transport));
      }),
  );

  effectIt.live(
    "delivers bounded, redacted MCP outputs beyond 500 chars through count, generate, and tool rows while capping diagnostics",
    () =>
      Effect.gen(function* () {
        const sessionApiKey = "custom-session-secret-key-987654";
        const mcpBareSecret = "ec-mcp-tail-secret-999";
        const mcpAuthHeader = `Bearer ${mcpBareSecret}`;
        const tailOauthSecret = "ya29.tail-oauth-secret-123456";
        const tailAiKey = "AIzaSyTailSecretKey1234567890";
        const overflowOauthSecret = "ya29.overflow-secret-999999";

        const mediumPayload = [
          "A".repeat(700),
          "TAIL_MARKER_BEYOND_500",
          `oauth=${tailOauthSecret}`,
          `aikey=${tailAiKey}`,
          `header=${mcpAuthHeader}`,
          `bare=${mcpBareSecret}`,
          `session=${sessionApiKey}`,
          "END_MARKER_1200",
        ].join("\n");

        const hugePayload = [
          "B".repeat(47_970),
          "HEAD_NEAR_LIMIT",
          sessionApiKey,
          "C".repeat(4_000),
          "OVERFLOW_TAIL_MARKER",
          overflowOauthSecret,
        ].join("\n");

        const fakeMcp = yield* startFakeMcpServer((_name, args) => {
          if (args.path === "src/medium.ts") return mediumPayload;
          if (args.path === "src/huge.ts") return hugePayload;
          return "unexpected";
        });

        const countRequests: Array<Record<string, unknown>> = [];
        const streamRequests: Array<Record<string, unknown>> = [];
        let streamRound = 0;

        const transport: GeminiTestTransportService = {
          fetch: async (input, init) => {
            const url = String(input);
            const headers = new Headers(init?.headers);
            const key = headers.get("x-goog-api-key") ?? "";
            if (key !== sessionApiKey) {
              return new Response(JSON.stringify({ error: { message: "bad key" } }), {
                status: 401,
              });
            }
            const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
            if (url.endsWith(":countTokens")) {
              countRequests.push(parsed);
              return new Response(JSON.stringify({ totalTokens: 250 }), { status: 200 });
            }
            if (url.includes(":streamGenerateContent?alt=sse")) {
              streamRound += 1;
              streamRequests.push(parsed);
              if (streamRound === 1) {
                return new Response(
                  makeSseStream([
                    {
                      responseId: "resp_mcp_len_1",
                      candidates: [
                        {
                          content: {
                            role: "model",
                            parts: [
                              {
                                functionCall: {
                                  id: "fc_med",
                                  name: "ec_ws_read",
                                  args: { path: "src/medium.ts" },
                                },
                              },
                            ],
                          },
                          finishReason: "STOP",
                        },
                      ],
                      usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 20 },
                    },
                  ]),
                  { status: 200, headers: { "Content-Type": "text/event-stream" } },
                );
              }
              if (streamRound === 2) {
                return new Response(
                  makeSseStream([
                    {
                      responseId: "resp_mcp_len_2",
                      candidates: [
                        {
                          content: {
                            role: "model",
                            parts: [
                              {
                                functionCall: {
                                  id: "fc_huge",
                                  name: "ec_ws_read",
                                  args: { path: "src/huge.ts" },
                                },
                              },
                            ],
                          },
                          finishReason: "STOP",
                        },
                      ],
                      usageMetadata: { promptTokenCount: 400, candidatesTokenCount: 20 },
                    },
                  ]),
                  { status: 200, headers: { "Content-Type": "text/event-stream" } },
                );
              }
              if (streamRound === 3) {
                return new Response(
                  makeSseStream([
                    {
                      responseId: "resp_mcp_len_3",
                      candidates: [
                        {
                          content: {
                            role: "model",
                            parts: [{ text: "Read both medium and huge files." }],
                          },
                          finishReason: "STOP",
                        },
                      ],
                      usageMetadata: { promptTokenCount: 900, candidatesTokenCount: 25 },
                    },
                  ]),
                  { status: 200, headers: { "Content-Type": "text/event-stream" } },
                );
              }
              return new Response(
                JSON.stringify({
                  error: {
                    message: `${"E".repeat(650)} ${sessionApiKey} ${tailOauthSecret}`,
                  },
                }),
                { status: 500 },
              );
            }
            return new Response("not found", { status: 404 });
          },
        };

        const settingsLayer = makeSettingsLayer({
          ...DEFAULT_SERVER_SETTINGS,
          geminiApiBudget: {
            monthlySpendLimitMicroUsd: 50_000_000,
            billingPeriodAnchorDay: 1,
            maxConcurrentRequests: 2,
            maxOutputTokens: 4_096,
          },
        });
        const baseLayer = Layer.mergeAll(
          Sqlite.layerMemory,
          settingsLayer,
          NodeCrypto.layer,
          NodeServices.layer,
          McpProviderSessions.layer,
          Layer.mergeAll(
            TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
            NodeCrypto.layer,
          ),
        );
        const layer = GeminiAccountingServer.layerLive.pipe(Layer.provideMerge(baseLayer));

        yield* Effect.gen(function* () {
          const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
          const instanceId = ProviderInstanceId.make("gemini-mcp-bounds");
          const threadId = ThreadId.make("thread:gemini-mcp-bounds");

          yield* mcpSessions.set({
            environmentId: EnvironmentId.make("env-local"),
            threadId,
            providerInstanceId: instanceId,
            providerSessionId: ProviderSessionId.make("sess:gemini-mcp-bounds"),
            endpoint: fakeMcp.url,
            authorizationHeader: mcpAuthHeader,
            browserToolsAvailable: false,
          });

          const instance = yield* GeminiDriver.create({
            instanceId,
            displayName: "Gemini MCP Bounds",
            enabled: true,
            environment: [],
            config: { enabled: true, authMode: "api-key", gcpProjectId: "" },
          });

          const started = yield* instance.auth!.start(
            "auth-mcp-bounds",
            Effect.void,
            "gemini-api-key",
          );
          const prompt =
            started.interaction?.type === "credentials"
              ? started
              : Option.getOrThrow(
                  yield* instance.auth!.subscribe("auth-mcp-bounds").pipe(
                    Stream.filter(
                      (state) =>
                        state.interaction?.type === "credentials" ||
                        state.phase === "failed" ||
                        state.phase === "succeeded",
                    ),
                    Stream.runHead,
                  ),
                );
          yield* instance.auth!.respond!("auth-mcp-bounds", {
            instanceId,
            flowId: prompt.flowId!,
            interactionId: prompt.interaction!.id,
            response: { type: "credentials", values: { apiKey: sessionApiKey } },
          });
          const authDone = Option.getOrThrow(
            yield* instance.auth!.subscribe("auth-mcp-bounds").pipe(
              Stream.filter((state) => state.phase === "succeeded" || state.phase === "failed"),
              Stream.runHead,
            ),
          );
          expect(authDone.phase).toBe("succeeded");

          const runtime = yield* instance.orchestrationAdapter.openSession({
            providerSessionId: ProviderSessionId.make("sess:gemini-mcp-bounds"),
            threadId,
            modelSelection: { instanceId, model: "gemini-3.1-pro-preview" },
            runtimePolicy: {
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });
          const providerThread = yield* runtime.ensureThread({
            threadId,
            modelSelection: { instanceId, model: "gemini-3.1-pro-preview" },
            runtimePolicy: {
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });

          const eventsFiber = yield* Effect.forkChild(collectUntilTerminal(runtime));
          yield* runtime.startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              model: "gemini-3.1-pro-preview",
              text: "Read src/medium.ts then src/huge.ts",
              runId: RunId.make("run:mcp-bounds-1"),
              attemptId: RunAttemptId.make("attempt:mcp-bounds-1"),
              runOrdinal: 1,
            }),
          );
          const events = yield* Fiber.join(eventsFiber);
          const terminal = events.find((e) => e.type === "turn.terminal");
          expect(terminal?.type === "turn.terminal" && terminal.status).toBe("completed");

          const completedToolRows = events.flatMap((e) =>
            e.type === "turn_item.updated" &&
            e.turnItem.type === "dynamic_tool" &&
            e.turnItem.status === "completed"
              ? [e.turnItem]
              : [],
          );
          expect(completedToolRows).toHaveLength(2);

          const turnCounts = countRequests.filter((body) => body.systemInstruction !== undefined);
          expect(turnCounts).toHaveLength(3);
          expect(streamRequests).toHaveLength(3);

          const extractFunctionResponseOutput = (
            req: Record<string, unknown>,
            contentIdx: number,
          ): string => {
            const contents = req.contents as Array<{
              readonly parts: ReadonlyArray<{
                readonly functionResponse?: { readonly response?: { readonly output?: string } };
              }>;
            }>;
            return contents[contentIdx]?.parts[0]?.functionResponse?.response?.output ?? "";
          };

          const mediumCountOutput = extractFunctionResponseOutput(turnCounts[1]!, 2);
          const mediumStreamOutput = extractFunctionResponseOutput(streamRequests[1]!, 2);
          const mediumRowOutput = completedToolRows[0]!.output ?? "";

          expect(mediumCountOutput).toBe(mediumStreamOutput);
          expect(mediumRowOutput).toBe(mediumStreamOutput);
          expect(mediumStreamOutput.length).toBeGreaterThan(500);
          expect(mediumStreamOutput.length).toBeLessThanOrEqual(48_000);
          expect(mediumStreamOutput).toContain("TAIL_MARKER_BEYOND_500");
          expect(mediumStreamOutput).toContain("END_MARKER_1200");
          expect(mediumStreamOutput).not.toContain("\n...[output truncated]");
          expect(mediumStreamOutput).not.toContain(tailOauthSecret);
          expect(mediumStreamOutput).not.toContain(tailAiKey);
          expect(mediumStreamOutput).not.toContain(mcpBareSecret);
          expect(mediumStreamOutput).not.toContain(sessionApiKey);
          expect(mediumStreamOutput).toContain("[REDACTED_TOKEN]");
          expect(mediumStreamOutput).toContain("[REDACTED_KEY]");
          expect(mediumStreamOutput).toContain("[REDACTED]");

          const hugeCountOutput = extractFunctionResponseOutput(turnCounts[2]!, 4);
          const hugeStreamOutput = extractFunctionResponseOutput(streamRequests[2]!, 4);
          const hugeRowOutput = completedToolRows[1]!.output ?? "";

          expect(hugeCountOutput).toBe(hugeStreamOutput);
          expect(hugeRowOutput).toBe(hugeStreamOutput);
          expect(hugeStreamOutput.endsWith("\n...[output truncated]")).toBe(true);
          expect(hugeStreamOutput.slice(0, -"\n...[output truncated]".length).length).toBe(48_000);
          expect(hugeStreamOutput).toContain("HEAD_NEAR_LIMIT");
          expect(hugeStreamOutput).not.toContain("OVERFLOW_TAIL_MARKER");
          expect(hugeStreamOutput).not.toContain(sessionApiKey);
          expect(hugeStreamOutput).not.toContain("custom-session-secret");
          expect(hugeStreamOutput).not.toContain(overflowOauthSecret);

          // Diagnostic wrapper stays capped at 500 chars both directly and on upstream errors.
          const diagSample = redactGeminiSecrets(`${"D".repeat(700)} ${sessionApiKey}`, [
            sessionApiKey,
          ]);
          expect(diagSample.length).toBe(500);
          expect(diagSample).not.toContain(sessionApiKey);

          const diagErrFiber = yield* Effect.forkChild(collectUntilTerminal(runtime));
          yield* runtime.startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              model: "gemini-3.1-pro-preview",
              text: "Trigger long upstream error",
              runId: RunId.make("run:mcp-bounds-2"),
              attemptId: RunAttemptId.make("attempt:mcp-bounds-2"),
              runOrdinal: 2,
            }),
          );
          const diagErrEvents = yield* Fiber.join(diagErrFiber);
          const diagErrTerminal = diagErrEvents.find((e) => e.type === "turn.terminal");
          expect(diagErrTerminal?.type === "turn.terminal" && diagErrTerminal.status).toBe(
            "failed",
          );
          if (diagErrTerminal?.type === "turn.terminal" && diagErrTerminal.status === "failed") {
            expect(diagErrTerminal.failure.message.length).toBeLessThanOrEqual(500);
            expect(diagErrTerminal.failure.message).not.toContain(sessionApiKey);
            expect(diagErrTerminal.failure.message).not.toContain(tailOauthSecret);
          }
        }).pipe(Effect.provide(layer), Effect.provideService(GeminiTestTransport, transport));
      }),
  );

  effectIt.live(
    "recovers original user task and constraints exactly once across Continue, repeated exhaustion, and resubmission while isolating rollback, other failures, and sibling threads",
    () =>
      Effect.gen(function* () {
        const fakeMcp = yield* startFakeMcpServer(
          (_name, args) => `read ok ${String(args.path ?? "")}`,
        );

        type RequestPlan =
          | { readonly mode: "loop_forever"; readonly prefix: string }
          | { readonly mode: "complete_once"; readonly replyText: string }
          | { readonly mode: "upstream_500" };

        let activePlan: RequestPlan = { mode: "complete_once", replyText: "unused" };
        let planStep = 0;

        const countRequests: Array<Record<string, unknown>> = [];
        const streamRequests: Array<Record<string, unknown>> = [];

        const transport: GeminiTestTransportService = {
          getAccessToken: () => "ya29.round-limit-token",
          fetch: async (input, init) => {
            const url = String(input);
            const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
            if (url.endsWith(":countTokens")) {
              if (parsed.systemInstruction !== undefined) {
                countRequests.push(parsed);
              }
              return new Response(JSON.stringify({ totalTokens: 150 }), { status: 200 });
            }
            if (url.includes(":streamGenerateContent?alt=sse")) {
              streamRequests.push(parsed);
              planStep += 1;
              if (activePlan.mode === "upstream_500") {
                return new Response(JSON.stringify({ error: { message: "transient 500" } }), {
                  status: 500,
                });
              }
              if (activePlan.mode === "loop_forever") {
                if (planStep > 30) {
                  return new Response(
                    makeSseStream([
                      {
                        responseId: `resp_${activePlan.prefix}_fallback_${planStep}`,
                        candidates: [
                          {
                            content: {
                              role: "model",
                              parts: [
                                { text: "Finite safety fallback after 30 identical rounds." },
                              ],
                            },
                            finishReason: "STOP",
                          },
                        ],
                        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 15 },
                      },
                    ]),
                    { status: 200, headers: { "Content-Type": "text/event-stream" } },
                  );
                }
                const canonicalArgs =
                  planStep % 2 === 0
                    ? { mode: "read", path: `src/stuck_${activePlan.prefix}.ts` }
                    : { path: `src/stuck_${activePlan.prefix}.ts`, mode: "read" };
                return new Response(
                  makeSseStream([
                    {
                      responseId: `resp_${activePlan.prefix}_${planStep}`,
                      candidates: [
                        {
                          content: {
                            role: "model",
                            parts: [
                              {
                                thought: true,
                                text: `failed thought ${activePlan.prefix} #${planStep}`,
                                thoughtSignature: `sig_${activePlan.prefix}_${planStep}`,
                              },
                              {
                                functionCall: {
                                  id: `fc_${activePlan.prefix}_${planStep}`,
                                  name: "ec_ws_read",
                                  args: canonicalArgs,
                                },
                                thoughtSignature: `sig_fc_${activePlan.prefix}_${planStep}`,
                              },
                            ],
                          },
                          finishReason: "STOP",
                        },
                      ],
                      usageMetadata: {
                        promptTokenCount: 100,
                        candidatesTokenCount: 15,
                        thoughtsTokenCount: 5,
                      },
                    },
                  ]),
                  { status: 200, headers: { "Content-Type": "text/event-stream" } },
                );
              }
              return new Response(
                makeSseStream([
                  {
                    responseId: `resp_done_${streamRequests.length}`,
                    candidates: [
                      {
                        content: {
                          role: "model",
                          parts: [{ text: activePlan.replyText }],
                        },
                        finishReason: "STOP",
                      },
                    ],
                    usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 15 },
                  },
                ]),
                { status: 200, headers: { "Content-Type": "text/event-stream" } },
              );
            }
            return new Response("not found", { status: 404 });
          },
        };

        const settingsLayer = makeSettingsLayer({
          ...DEFAULT_SERVER_SETTINGS,
          geminiApiBudget: {
            monthlySpendLimitMicroUsd: 50_000_000,
            billingPeriodAnchorDay: 1,
            maxConcurrentRequests: 4,
            maxOutputTokens: 4_096,
          },
        });
        const baseLayer = Layer.mergeAll(
          Sqlite.layerMemory,
          settingsLayer,
          NodeCrypto.layer,
          NodeServices.layer,
          McpProviderSessions.layer,
          Layer.mergeAll(
            TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
            NodeCrypto.layer,
          ),
        );
        const layer = GeminiAccountingServer.layerLive.pipe(Layer.provideMerge(baseLayer));

        const countOccurrences = (haystack: string, needle: string): number =>
          needle.length === 0 ? 0 : haystack.split(needle).length - 1;

        const serializeContents = (req: Record<string, unknown>): string =>
          JSON.stringify(req.contents ?? []);

        yield* Effect.gen(function* () {
          const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
          const instanceId = ProviderInstanceId.make("gemini-round-limit");
          const threadAId = ThreadId.make("thread:gemini-round-limit-a");
          const threadBId = ThreadId.make("thread:gemini-round-limit-b");

          for (const [tid, sid] of [
            [threadAId, ProviderSessionId.make("sess:gemini-round-limit-a")],
            [threadBId, ProviderSessionId.make("sess:gemini-round-limit-b")],
          ] as const) {
            yield* mcpSessions.set({
              environmentId: EnvironmentId.make("env-local"),
              threadId: tid,
              providerInstanceId: instanceId,
              providerSessionId: sid,
              endpoint: fakeMcp.url,
              authorizationHeader: "Bearer ec-mcp-round-secret",
              browserToolsAvailable: false,
            });
          }

          const instance = yield* GeminiDriver.create({
            instanceId,
            displayName: "Gemini Round Limit",
            enabled: true,
            environment: [],
            config: { enabled: true, authMode: "adc", gcpProjectId: "round-proj-1" },
          });

          const runtime = yield* instance.orchestrationAdapter.openSession({
            providerSessionId: ProviderSessionId.make("sess:gemini-round-limit-a"),
            threadId: threadAId,
            modelSelection: { instanceId, model: "gemini-3.1-flash-lite" },
            runtimePolicy: {
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });
          const runtimeB = yield* instance.orchestrationAdapter.openSession({
            providerSessionId: ProviderSessionId.make("sess:gemini-round-limit-b"),
            threadId: threadBId,
            modelSelection: { instanceId, model: "gemini-3.1-flash-lite" },
            runtimePolicy: {
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });
          const threadA = yield* runtime.ensureThread({
            threadId: threadAId,
            modelSelection: { instanceId, model: "gemini-3.1-flash-lite" },
            runtimePolicy: {
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });
          const threadB = yield* runtimeB.ensureThread({
            threadId: threadBId,
            modelSelection: { instanceId, model: "gemini-3.1-flash-lite" },
            runtimePolicy: {
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });

          const runTurn = (opts: {
            readonly sessionRuntime?: typeof runtime;
            readonly threadId: ThreadId;
            readonly providerThread: typeof threadA;
            readonly text: string;
            readonly tag: string;
            readonly ordinal: number;
            readonly plan: RequestPlan;
          }) =>
            Effect.gen(function* () {
              const targetRuntime = opts.sessionRuntime ?? runtime;
              activePlan = opts.plan;
              planStep = 0;
              const startCount = countRequests.length;
              const startStream = streamRequests.length;
              const eventsFiber = yield* Effect.forkChild(collectUntilTerminal(targetRuntime));
              yield* targetRuntime.startTurn(
                makeTurnInput({
                  threadId: opts.threadId,
                  providerThread: opts.providerThread,
                  instanceId,
                  model: "gemini-3.1-flash-lite",
                  text: opts.text,
                  runId: RunId.make(`run:${opts.tag}`),
                  attemptId: RunAttemptId.make(`attempt:${opts.tag}`),
                  runOrdinal: opts.ordinal,
                }),
              );
              const events = yield* Fiber.join(eventsFiber);
              const terminal = events.find((e) => e.type === "turn.terminal");
              const lastTurnUpdate = [...events]
                .reverse()
                .find(
                  (
                    e,
                  ): e is Extract<
                    ProviderAdapter.ProviderAdapterV2Event,
                    { type: "provider_turn.updated" }
                  > => e.type === "provider_turn.updated",
                );
              return {
                events,
                terminal,
                providerTurn: lastTurnUpdate?.providerTurn,
                turnCounts: countRequests.slice(startCount),
                turnStreams: streamRequests.slice(startStream),
              };
            });

          const originalTask =
            "Audit auth.ts and list security findings. Constraint: read-only, do not edit any files.";

          // 1. Real 25-round exhaustion on Thread A.
          const turn1 = yield* runTurn({
            threadId: threadAId,
            providerThread: threadA,
            text: originalTask,
            tag: "rl-1",
            ordinal: 1,
            plan: { mode: "loop_forever", prefix: "t1" },
          });
          expect(turn1.turnCounts).toHaveLength(25);
          expect(turn1.turnStreams).toHaveLength(25);
          expect(turn1.terminal?.type === "turn.terminal" && turn1.terminal.status).toBe("failed");
          if (turn1.terminal?.type === "turn.terminal" && turn1.terminal.status === "failed") {
            expect(turn1.terminal.failure.message).toContain(
              "25 consecutive identical tool rounds without progress",
            );
          }

          // 2. Sibling Thread B must not receive Thread A's recovered task.
          const siblingTurn = yield* runTurn({
            sessionRuntime: runtimeB,
            threadId: threadBId,
            providerThread: threadB,
            text: "Continue",
            tag: "rl-sibling",
            ordinal: 1,
            plan: { mode: "complete_once", replyText: "Thread B done." },
          });
          expect(
            siblingTurn.terminal?.type === "turn.terminal" && siblingTurn.terminal.status,
          ).toBe("completed");
          expect(serializeContents(siblingTurn.turnStreams[0]!)).not.toContain(originalTask);
          expect(siblingTurn.turnStreams[0]!.contents).toEqual([
            { role: "user", parts: [{ text: "Continue" }] },
          ]);

          // 3. Repeated exhaustion on Thread A with "Continue" still hits 25 rounds and preserves task once.
          const turn2 = yield* runTurn({
            threadId: threadAId,
            providerThread: threadA,
            text: "Continue",
            tag: "rl-2",
            ordinal: 2,
            plan: { mode: "loop_forever", prefix: "t2" },
          });
          expect(turn2.turnCounts).toHaveLength(25);
          expect(turn2.turnStreams).toHaveLength(25);
          expect(turn2.terminal?.type === "turn.terminal" && turn2.terminal.status).toBe("failed");
          const turn2FirstCount = serializeContents(turn2.turnCounts[0]!);
          const turn2FirstStream = serializeContents(turn2.turnStreams[0]!);
          expect(turn2FirstCount).toBe(turn2FirstStream);
          expect(countOccurrences(turn2FirstStream, originalTask)).toBe(1);
          expect(countOccurrences(turn2FirstStream, "Continue")).toBe(1);
          expect(turn2FirstStream).not.toContain("functionCall");
          expect(turn2FirstStream).not.toContain("functionResponse");
          expect(turn2FirstStream).not.toContain("failed thought");
          expect(turn2FirstStream).not.toContain("thoughtSignature");
          expect(
            (turn2.turnStreams[0]!.contents as ReadonlyArray<{ readonly role: string }>).map(
              (c) => c.role,
            ),
          ).toEqual(["user"]);

          // 4. Next "Continue" recovers originalTask exactly once (no nesting) and succeeds.
          const turn3 = yield* runTurn({
            threadId: threadAId,
            providerThread: threadA,
            text: "Continue",
            tag: "rl-3",
            ordinal: 3,
            plan: { mode: "complete_once", replyText: "Audit complete with no edits." },
          });
          expect(turn3.terminal?.type === "turn.terminal" && turn3.terminal.status).toBe(
            "completed",
          );
          const turn3FirstStream = serializeContents(turn3.turnStreams[0]!);
          expect(serializeContents(turn3.turnCounts[0]!)).toBe(turn3FirstStream);
          expect(countOccurrences(turn3FirstStream, originalTask)).toBe(1);
          expect(countOccurrences(turn3FirstStream, "Continue")).toBe(1);
          expect(turn3FirstStream).not.toContain("functionCall");
          expect(turn3FirstStream).not.toContain("functionResponse");
          expect(turn3FirstStream).not.toContain("failed thought");

          // 5. After success, pending recovery is consumed; follow-up carries task only once in committed history.
          const turn4 = yield* runTurn({
            threadId: threadAId,
            providerThread: threadA,
            text: "Summarize the top risk.",
            tag: "rl-4",
            ordinal: 4,
            plan: { mode: "complete_once", replyText: "Top risk summarized." },
          });
          expect(turn4.terminal?.type === "turn.terminal" && turn4.terminal.status).toBe(
            "completed",
          );
          const turn4Contents = turn4.turnStreams[0]!.contents as ReadonlyArray<{
            readonly role: string;
            readonly parts: ReadonlyArray<{ readonly text?: string }>;
          }>;
          expect(turn4Contents.map((c) => c.role)).toEqual(["user", "model", "user"]);
          expect(countOccurrences(serializeContents(turn4.turnStreams[0]!), originalTask)).toBe(1);
          expect(turn4Contents[2]!.parts[0]!.text).toBe("Summarize the top risk.");

          // 6. Resubmitting the exact same task after a round-limit failure must not duplicate it.
          const resubTask = "Verify schema constraints strictly. Constraint: zero regressions.";
          const turn5 = yield* runTurn({
            threadId: threadAId,
            providerThread: threadA,
            text: resubTask,
            tag: "rl-5",
            ordinal: 5,
            plan: { mode: "loop_forever", prefix: "t5" },
          });
          expect(turn5.turnStreams).toHaveLength(25);
          expect(turn5.terminal?.type === "turn.terminal" && turn5.terminal.status).toBe("failed");

          const turn6 = yield* runTurn({
            threadId: threadAId,
            providerThread: threadA,
            text: resubTask,
            tag: "rl-6",
            ordinal: 6,
            plan: { mode: "complete_once", replyText: "Schema constraints verified." },
          });
          expect(turn6.terminal?.type === "turn.terminal" && turn6.terminal.status).toBe(
            "completed",
          );
          const turn6Contents = turn6.turnStreams[0]!.contents as ReadonlyArray<{
            readonly role: string;
            readonly parts: ReadonlyArray<{ readonly text?: string }>;
          }>;
          expect(countOccurrences(serializeContents(turn6.turnStreams[0]!), resubTask)).toBe(1);
          expect(turn6Contents[turn6Contents.length - 1]!.parts[0]!.text).toBe(resubTask);

          // 7. Rollback (both provider_turn and thread_start) clears pending round-limit recovery.
          const rolledBackTask = "Uncommitted task before rollback. Constraint: discard on undo.";
          const turn7 = yield* runTurn({
            threadId: threadAId,
            providerThread: threadA,
            text: rolledBackTask,
            tag: "rl-7",
            ordinal: 7,
            plan: { mode: "loop_forever", prefix: "t7" },
          });
          expect(turn7.turnStreams).toHaveLength(25);
          expect(turn7.terminal?.type === "turn.terminal" && turn7.terminal.status).toBe("failed");

          expect(turn6.providerTurn).toBeDefined();
          yield* runtime.rollbackThread({
            providerThread: threadA,
            target: {
              type: "provider_turn",
              checkpointId: CheckpointId.make("chk:rl-6"),
              appRunOrdinal: 6,
              providerTurn: turn6.providerTurn!,
            },
            providerThreadTurns: [turn6.providerTurn!],
          });

          const turn8 = yield* runTurn({
            threadId: threadAId,
            providerThread: threadA,
            text: "Continue",
            tag: "rl-8",
            ordinal: 8,
            plan: { mode: "complete_once", replyText: "Continued after provider_turn rollback." },
          });
          expect(turn8.terminal?.type === "turn.terminal" && turn8.terminal.status).toBe(
            "completed",
          );
          expect(countOccurrences(serializeContents(turn8.turnStreams[0]!), rolledBackTask)).toBe(
            0,
          );

          const rolledBackStartTask = "Task before thread_start rollback.";
          const turn9 = yield* runTurn({
            threadId: threadAId,
            providerThread: threadA,
            text: rolledBackStartTask,
            tag: "rl-9",
            ordinal: 9,
            plan: { mode: "loop_forever", prefix: "t9" },
          });
          expect(turn9.turnStreams).toHaveLength(25);
          expect(turn9.terminal?.type === "turn.terminal" && turn9.terminal.status).toBe("failed");

          yield* runtime.rollbackThread({
            providerThread: threadA,
            target: {
              type: "thread_start",
              checkpointId: CheckpointId.make("chk:rl-start"),
              appRunOrdinal: 0,
            },
            providerThreadTurns: [],
          });

          const turn10 = yield* runTurn({
            threadId: threadAId,
            providerThread: threadA,
            text: "Continue",
            tag: "rl-10",
            ordinal: 10,
            plan: { mode: "complete_once", replyText: "Fresh thread start." },
          });
          expect(turn10.terminal?.type === "turn.terminal" && turn10.terminal.status).toBe(
            "completed",
          );
          expect(turn10.turnStreams[0]!.contents).toEqual([
            { role: "user", parts: [{ text: "Continue" }] },
          ]);

          // 8. Non-round-limit failure (upstream 500) must not arm round-limit recovery.
          const transientTask = "Transient upstream 500 task should stay isolated.";
          const turn11 = yield* runTurn({
            threadId: threadAId,
            providerThread: threadA,
            text: transientTask,
            tag: "rl-11",
            ordinal: 11,
            plan: { mode: "upstream_500" },
          });
          expect(turn11.terminal?.type === "turn.terminal" && turn11.terminal.status).toBe(
            "failed",
          );

          const turn12 = yield* runTurn({
            threadId: threadAId,
            providerThread: threadA,
            text: "Continue",
            tag: "rl-12",
            ordinal: 12,
            plan: { mode: "complete_once", replyText: "Isolated after upstream 500." },
          });
          expect(turn12.terminal?.type === "turn.terminal" && turn12.terminal.status).toBe(
            "completed",
          );
          expect(countOccurrences(serializeContents(turn12.turnStreams[0]!), transientTask)).toBe(
            0,
          );

          // 9. Redirection across repeated 25-round limits preserves A and B chronologically without synthetic instructions.
          const taskA = "Edit src/auth.ts to refactor token refresh.";
          const redirectB =
            "Stop editing src/auth.ts. ONLY summarize README.md and never edit any files.";
          const turn13 = yield* runTurn({
            threadId: threadAId,
            providerThread: threadA,
            text: taskA,
            tag: "rl-13",
            ordinal: 13,
            plan: { mode: "loop_forever", prefix: "t13" },
          });
          expect(turn13.turnCounts).toHaveLength(25);
          expect(turn13.turnStreams).toHaveLength(25);
          expect(turn13.terminal?.type === "turn.terminal" && turn13.terminal.status).toBe(
            "failed",
          );

          const turn14 = yield* runTurn({
            threadId: threadAId,
            providerThread: threadA,
            text: redirectB,
            tag: "rl-14",
            ordinal: 14,
            plan: { mode: "loop_forever", prefix: "t14" },
          });
          expect(turn14.turnCounts).toHaveLength(25);
          expect(turn14.turnStreams).toHaveLength(25);
          expect(turn14.terminal?.type === "turn.terminal" && turn14.terminal.status).toBe(
            "failed",
          );
          const turn14FirstStream = serializeContents(turn14.turnStreams[0]!);
          expect(serializeContents(turn14.turnCounts[0]!)).toBe(turn14FirstStream);
          expect(countOccurrences(turn14FirstStream, taskA)).toBe(1);
          expect(countOccurrences(turn14FirstStream, redirectB)).toBe(1);
          expect(turn14FirstStream.indexOf(taskA)).toBeLessThan(
            turn14FirstStream.indexOf(redirectB),
          );
          const turn14Contents = turn14.turnStreams[0]!.contents as ReadonlyArray<{
            readonly role: string;
            readonly parts: ReadonlyArray<{ readonly text?: string }>;
          }>;
          const turn14LastUser = turn14Contents[turn14Contents.length - 1]!;
          expect(turn14LastUser.role).toBe("user");
          expect(turn14LastUser.parts.map((part) => part.text)).toEqual([taskA, redirectB]);
          expect(turn14FirstStream).not.toContain("Original user request to continue");
          expect(turn14FirstStream).not.toContain("Previous attempt hit the tool-round limit");
          expect(turn14FirstStream).not.toContain("functionCall");
          expect(turn14FirstStream).not.toContain("failed thought");

          const turn15 = yield* runTurn({
            threadId: threadAId,
            providerThread: threadA,
            text: "Continue",
            tag: "rl-15",
            ordinal: 15,
            plan: { mode: "complete_once", replyText: "README summarized without edits." },
          });
          expect(turn15.terminal?.type === "turn.terminal" && turn15.terminal.status).toBe(
            "completed",
          );
          const turn15FirstStream = serializeContents(turn15.turnStreams[0]!);
          expect(serializeContents(turn15.turnCounts[0]!)).toBe(turn15FirstStream);
          expect(countOccurrences(turn15FirstStream, taskA)).toBe(1);
          expect(countOccurrences(turn15FirstStream, redirectB)).toBe(1);
          expect(turn15FirstStream.indexOf(taskA)).toBeLessThan(
            turn15FirstStream.indexOf(redirectB),
          );
          const turn15Contents = turn15.turnStreams[0]!.contents as ReadonlyArray<{
            readonly role: string;
            readonly parts: ReadonlyArray<{ readonly text?: string }>;
          }>;
          const turn15LastUser = turn15Contents[turn15Contents.length - 1]!;
          expect(turn15LastUser.role).toBe("user");
          expect(turn15LastUser.parts.map((part) => part.text)).toEqual([
            taskA,
            redirectB,
            "Continue",
          ]);
          expect(turn15FirstStream).not.toContain("Original user request to continue");
          expect(turn15FirstStream).not.toContain("Previous attempt hit the tool-round limit");
          expect(turn15FirstStream).not.toContain("functionCall");
          expect(turn15FirstStream).not.toContain("functionResponse");
          expect(turn15FirstStream).not.toContain("failed thought");
          expect(turn15FirstStream).not.toContain("thoughtSignature");
        }).pipe(Effect.provide(layer), Effect.provideService(GeminiTestTransport, transport));
      }),
  );

  effectIt.live(
    "continues progressing tool rounds past 25 with ordered history and accounting, resets no-progress streaks on input or result changes, and enforces cancellation, quota, and budget limits",
    () =>
      Effect.gen(function* () {
        let pollCounter = 0;
        const fakeMcp = yield* startFakeMcpServer((_name, args) => {
          const path = String(args.path ?? "");
          if (path === "src/poll.ts") {
            pollCounter += 1;
            return `poll update #${pollCounter}`;
          }
          if (path === "src/constant.ts") {
            return "constant unchanged output";
          }
          return `read ok ${path}`;
        });

        type ProgressPlan =
          | {
              readonly mode: "distinct_reads";
              readonly totalToolRounds: number;
              readonly finalReply: string;
            }
          | {
              readonly mode: "changing_results";
              readonly totalToolRounds: number;
              readonly finalReply: string;
            }
          | {
              readonly mode: "streak_reset";
              readonly finalReply: string;
            }
          | {
              readonly mode: "quota_after";
              readonly failAtStep: number;
              readonly maxSteps: number;
            }
          | { readonly mode: "complete_once"; readonly replyText: string };

        let activePlan: ProgressPlan = { mode: "complete_once", replyText: "unused" };
        let planStep = 0;
        let countStepGate:
          | { readonly afterStreamStep: number; readonly promise: Promise<void> }
          | undefined;

        const countRequests: Array<Record<string, unknown>> = [];
        const streamRequests: Array<Record<string, unknown>> = [];

        const makeToolRoundResponse = (
          prefix: string,
          step: number,
          args: Record<string, unknown>,
        ) =>
          new Response(
            makeSseStream([
              {
                responseId: `resp_${prefix}_${step}`,
                candidates: [
                  {
                    content: {
                      role: "model",
                      parts: [
                        {
                          thought: true,
                          text: `thought ${prefix} #${step}`,
                          thoughtSignature: `sig_${prefix}_${step}`,
                        },
                        {
                          functionCall: {
                            id: `fc_${prefix}_${step}`,
                            name: "ec_ws_read",
                            args,
                          },
                          thoughtSignature: `sig_fc_${prefix}_${step}`,
                        },
                      ],
                    },
                    finishReason: "STOP",
                  },
                ],
                usageMetadata: {
                  promptTokenCount: 100,
                  candidatesTokenCount: 15,
                  thoughtsTokenCount: 5,
                },
              },
            ]),
            { status: 200, headers: { "Content-Type": "text/event-stream" } },
          );

        const makeFinalResponse = (replyText: string) =>
          new Response(
            makeSseStream([
              {
                responseId: `resp_done_${streamRequests.length}`,
                candidates: [
                  {
                    content: {
                      role: "model",
                      parts: [{ text: replyText }],
                    },
                    finishReason: "STOP",
                  },
                ],
                usageMetadata: {
                  promptTokenCount: 100,
                  candidatesTokenCount: 20,
                  thoughtsTokenCount: 0,
                },
              },
            ]),
            { status: 200, headers: { "Content-Type": "text/event-stream" } },
          );

        const transport: GeminiTestTransportService = {
          getAccessToken: () => "ya29.progress-token",
          fetch: async (input, init) => {
            const url = String(input);
            const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
            if (url.endsWith(":countTokens")) {
              if (parsed.systemInstruction !== undefined) {
                const gate = countStepGate;
                if (gate && planStep === gate.afterStreamStep) {
                  await new Promise<void>((resolve, reject) => {
                    const signal = init?.signal;
                    if (signal?.aborted) {
                      reject(new DOMException("Aborted", "AbortError"));
                      return;
                    }
                    const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
                    signal?.addEventListener("abort", onAbort, { once: true });
                    void gate.promise.then(() => {
                      signal?.removeEventListener("abort", onAbort);
                      resolve();
                    });
                  });
                }
                countRequests.push(parsed);
              }
              return new Response(JSON.stringify({ totalTokens: 150 }), { status: 200 });
            }
            if (url.includes(":streamGenerateContent?alt=sse")) {
              streamRequests.push(parsed);
              planStep += 1;
              if (activePlan.mode === "distinct_reads") {
                if (planStep <= activePlan.totalToolRounds) {
                  return makeToolRoundResponse("distinct", planStep, {
                    path: `src/file_${planStep}.ts`,
                  });
                }
                return makeFinalResponse(activePlan.finalReply);
              }
              if (activePlan.mode === "changing_results") {
                if (planStep <= activePlan.totalToolRounds) {
                  return makeToolRoundResponse("poll", planStep, { path: "src/poll.ts" });
                }
                return makeFinalResponse(activePlan.finalReply);
              }
              if (activePlan.mode === "streak_reset") {
                // 24 identical (reordered keys), 1 different (step 25), 24 identical, then final answer.
                if (planStep <= 24 || (planStep >= 26 && planStep <= 49)) {
                  const args =
                    planStep % 2 === 0
                      ? { mode: "read", path: "src/constant.ts" }
                      : { path: "src/constant.ts", mode: "read" };
                  return makeToolRoundResponse("streak", planStep, args);
                }
                if (planStep === 25) {
                  return makeToolRoundResponse("streak", planStep, {
                    path: "src/reset_breaker.ts",
                    mode: "read",
                  });
                }
                return makeFinalResponse(activePlan.finalReply);
              }
              if (activePlan.mode === "quota_after") {
                if (planStep === activePlan.failAtStep) {
                  return new Response(
                    JSON.stringify({ error: { message: "Quota exceeded for model." } }),
                    { status: 429 },
                  );
                }
                if (planStep < activePlan.maxSteps) {
                  return makeToolRoundResponse("quota", planStep, {
                    path: `src/quota_${planStep}.ts`,
                  });
                }
                return makeFinalResponse("Finite fallback after quota plan.");
              }
              return makeFinalResponse(activePlan.replyText);
            }
            return new Response("not found", { status: 404 });
          },
        };

        const settingsLayer = makeSettingsLayer({
          ...DEFAULT_SERVER_SETTINGS,
          geminiApiBudget: {
            monthlySpendLimitMicroUsd: 50_000_000,
            billingPeriodAnchorDay: 1,
            maxConcurrentRequests: 4,
            maxOutputTokens: 4_096,
          },
        });
        const baseLayer = Layer.mergeAll(
          Sqlite.layerMemory,
          settingsLayer,
          NodeCrypto.layer,
          NodeServices.layer,
          McpProviderSessions.layer,
          Layer.mergeAll(
            TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
            NodeCrypto.layer,
          ),
        );
        const layer = GeminiAccountingServer.layerLive.pipe(Layer.provideMerge(baseLayer));

        yield* Effect.gen(function* () {
          const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
          const geminiAccounting = yield* GeminiAccountingServer.GeminiAccounting;
          const serverSettings = yield* ServerSettingsService;
          const instanceId = ProviderInstanceId.make("gemini-progress");
          const threadId = ThreadId.make("thread:gemini-progress");
          const sessionId = ProviderSessionId.make("sess:gemini-progress");

          yield* mcpSessions.set({
            environmentId: EnvironmentId.make("env-local"),
            threadId,
            providerInstanceId: instanceId,
            providerSessionId: sessionId,
            endpoint: fakeMcp.url,
            authorizationHeader: "Bearer ec-mcp-progress-secret",
            browserToolsAvailable: false,
          });

          const instance = yield* GeminiDriver.create({
            instanceId,
            displayName: "Gemini Progress",
            enabled: true,
            environment: [],
            config: { enabled: true, authMode: "adc", gcpProjectId: "progress-proj-1" },
          });

          const runtime = yield* instance.orchestrationAdapter.openSession({
            providerSessionId: sessionId,
            threadId,
            modelSelection: { instanceId, model: "gemini-3.1-flash-lite" },
            runtimePolicy: {
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });

          const providerThread = yield* runtime.ensureThread({
            threadId,
            modelSelection: { instanceId, model: "gemini-3.1-flash-lite" },
            runtimePolicy: {
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });

          const runTurn = (opts: {
            readonly text: string;
            readonly tag: string;
            readonly ordinal: number;
            readonly plan: ProgressPlan;
            readonly gate?: { readonly afterStreamStep: number; readonly promise: Promise<void> };
            readonly onEvent?: Parameters<typeof collectUntilTerminal>[1];
          }) =>
            Effect.gen(function* () {
              activePlan = opts.plan;
              planStep = 0;
              countStepGate = opts.gate;
              const startCount = countRequests.length;
              const startStream = streamRequests.length;
              const startMcpCalls = fakeMcp.toolCalls.length;
              const eventsFiber = yield* Effect.forkChild(
                collectUntilTerminal(runtime, opts.onEvent),
              );
              yield* runtime.startTurn(
                makeTurnInput({
                  threadId,
                  providerThread,
                  instanceId,
                  model: "gemini-3.1-flash-lite",
                  text: opts.text,
                  runId: RunId.make(`run:${opts.tag}`),
                  attemptId: RunAttemptId.make(`attempt:${opts.tag}`),
                  runOrdinal: opts.ordinal,
                }),
              );
              const events = yield* Fiber.join(eventsFiber);
              const terminals = events.filter((e) => e.type === "turn.terminal");
              const lastTurnUpdate = [...events]
                .reverse()
                .find(
                  (
                    e,
                  ): e is Extract<
                    ProviderAdapter.ProviderAdapterV2Event,
                    { type: "provider_turn.updated" }
                  > => e.type === "provider_turn.updated",
                );
              const finalAssistant = [...events]
                .reverse()
                .find(
                  (
                    e,
                  ): e is Extract<
                    ProviderAdapter.ProviderAdapterV2Event,
                    { type: "message.updated" }
                  > => e.type === "message.updated" && e.message.role === "assistant",
                );
              return {
                events,
                terminals,
                terminal: terminals[0],
                providerTurn: lastTurnUpdate?.providerTurn,
                finalAssistantText: finalAssistant?.message.text ?? "",
                turnCounts: countRequests.slice(startCount),
                turnStreams: streamRequests.slice(startStream),
                mcpCalls: fakeMcp.toolCalls.slice(startMcpCalls),
              };
            });

          // 1. 28 distinct tool reads complete in one turn past 25 with ordered history and full accounting.
          const distinctTurn = yield* runTurn({
            text: "Inspect all 28 modules and summarize.",
            tag: "prog-distinct",
            ordinal: 1,
            plan: {
              mode: "distinct_reads",
              totalToolRounds: 28,
              finalReply: "Completed 28 distinct reads.",
            },
          });
          expect(distinctTurn.terminals).toHaveLength(1);
          expect(
            distinctTurn.terminal?.type === "turn.terminal" && distinctTurn.terminal.status,
          ).toBe("completed");
          expect(distinctTurn.finalAssistantText).toBe("Completed 28 distinct reads.");
          expect(distinctTurn.turnCounts).toHaveLength(29);
          expect(distinctTurn.turnStreams).toHaveLength(29);
          expect(distinctTurn.mcpCalls).toHaveLength(28);
          expect(distinctTurn.mcpCalls.map((c) => c.args.path)).toEqual(
            Array.from({ length: 28 }, (_, idx) => `src/file_${idx + 1}.ts`),
          );

          const finalDistinctContents = distinctTurn.turnStreams[28]!.contents as ReadonlyArray<{
            readonly role: string;
            readonly parts: ReadonlyArray<Record<string, unknown>>;
          }>;
          expect(finalDistinctContents).toHaveLength(1 + 28 * 2);
          expect(finalDistinctContents[0]!.role).toBe("user");
          for (let step = 1; step <= 28; step += 1) {
            const modelEntry = finalDistinctContents[step * 2 - 1]!;
            const responseEntry = finalDistinctContents[step * 2]!;
            expect(modelEntry.role).toBe("model");
            expect(responseEntry.role).toBe("user");
            const fcPart = modelEntry.parts.find((p) => "functionCall" in p) as
              | { readonly functionCall: { readonly args: { readonly path: string } } }
              | undefined;
            const frPart = responseEntry.parts[0] as {
              readonly functionResponse: { readonly response: { readonly output: string } };
            };
            expect(fcPart?.functionCall.args.path).toBe(`src/file_${step}.ts`);
            expect(frPart.functionResponse.response.output).toBe(`read ok src/file_${step}.ts`);
          }

          expect(distinctTurn.providerTurn?.turnTokenUsage).toMatchObject({
            usageStatus: "complete",
            inputTokens: 29 * 100,
            outputTokens: 28 * 20 + 20,
            reasoningTokens: 28 * 5,
          });
          const distinctAttr = yield* geminiAccounting.listAttribution({
            providerInstanceId: instanceId,
          });
          expect(distinctAttr[0]?.settledRequestCount).toBe(29);
          const distinctSnap = yield* geminiAccounting.snapshot({ scope: "application" });
          expect(distinctSnap.unresolvedRequestCount).toBe(0);
          expect(distinctSnap.activeConcurrentRequests).toBe(0);
          expect(distinctSnap.settledSpendMicroUsd).toBeGreaterThan(0);

          // Follow-up turn receives committed ordered history including final answer.
          const followUpTurn = yield* runTurn({
            text: "Confirm the count.",
            tag: "prog-followup",
            ordinal: 2,
            plan: { mode: "complete_once", replyText: "Confirmed 28." },
          });
          expect(
            followUpTurn.terminal?.type === "turn.terminal" && followUpTurn.terminal.status,
          ).toBe("completed");
          const followUpContents = followUpTurn.turnStreams[0]!.contents as ReadonlyArray<{
            readonly role: string;
            readonly parts: ReadonlyArray<{ readonly text?: string }>;
          }>;
          expect(followUpContents).toHaveLength(1 + 28 * 2 + 2);
          expect(followUpContents[followUpContents.length - 2]).toEqual({
            role: "model",
            parts: [{ text: "Completed 28 distinct reads." }],
          });
          expect(followUpContents[followUpContents.length - 1]).toEqual({
            role: "user",
            parts: [{ text: "Confirm the count." }],
          });

          // 2. Identical tool call with changing visible results progresses past 25.
          const changingResultsTurn = yield* runTurn({
            text: "Poll until ready.",
            tag: "prog-poll",
            ordinal: 3,
            plan: {
              mode: "changing_results",
              totalToolRounds: 27,
              finalReply: "Polling converged after 27 updates.",
            },
          });
          expect(changingResultsTurn.terminals).toHaveLength(1);
          expect(
            changingResultsTurn.terminal?.type === "turn.terminal" &&
              changingResultsTurn.terminal.status,
          ).toBe("completed");
          expect(changingResultsTurn.turnStreams).toHaveLength(28);
          expect(changingResultsTurn.finalAssistantText).toBe(
            "Polling converged after 27 updates.",
          );

          // 3. Streak reset: 24 identical (reordered keys, changing ids/thoughts/signatures) -> 1 different -> 24 identical -> finish.
          const streakResetTurn = yield* runTurn({
            text: "Check repeated read with reset in middle.",
            tag: "prog-reset",
            ordinal: 4,
            plan: {
              mode: "streak_reset",
              finalReply: "Reset streak completed after 49 tool rounds.",
            },
          });
          expect(streakResetTurn.terminals).toHaveLength(1);
          expect(
            streakResetTurn.terminal?.type === "turn.terminal" && streakResetTurn.terminal.status,
          ).toBe("completed");
          expect(streakResetTurn.turnStreams).toHaveLength(50);
          expect(streakResetTurn.finalAssistantText).toBe(
            "Reset streak completed after 49 tool rounds.",
          );

          // 4. Later cancellation past 25 interrupts cleanly without runaway rounds.
          let completedToolItems = 0;
          let activeTurnId:
            | Parameters<
                ProviderAdapter.ProviderAdapterV2SessionRuntime["interruptTurn"]
              >[0]["providerTurnId"]
            | undefined;
          let interruptSent = false;
          let releaseCancelGate!: () => void;
          const cancelGatePromise = new Promise<void>((resolve) => {
            releaseCancelGate = resolve;
          });
          const cancelledTurn = yield* runTurn({
            text: "Long sequence interrupted past 25.",
            tag: "prog-cancel",
            ordinal: 5,
            plan: {
              mode: "distinct_reads",
              totalToolRounds: 40,
              finalReply: "Should not finish after interrupt.",
            },
            gate: { afterStreamStep: 27, promise: cancelGatePromise },
            onEvent: (event) =>
              Effect.gen(function* () {
                if (event.type === "provider_turn.updated") {
                  activeTurnId = event.providerTurn.id;
                }
                if (
                  event.type === "turn_item.updated" &&
                  event.turnItem.type === "dynamic_tool" &&
                  event.turnItem.status === "completed"
                ) {
                  completedToolItems += 1;
                  if (completedToolItems === 27 && !interruptSent && activeTurnId !== undefined) {
                    interruptSent = true;
                    yield* runtime.interruptTurn({
                      providerThread,
                      providerTurnId: activeTurnId,
                    });
                    releaseCancelGate();
                  }
                }
              }),
          });
          expect(cancelledTurn.terminals).toHaveLength(1);
          expect(
            cancelledTurn.terminal?.type === "turn.terminal" && cancelledTurn.terminal.status,
          ).toBe("interrupted");
          expect(cancelledTurn.turnStreams).toHaveLength(27);

          // 5. Real provider quota error (429) past 25 fails cleanly and does not arm no-progress recovery.
          const quotaTask = "Quota-limited task past 25 rounds.";
          const quotaTurn = yield* runTurn({
            text: quotaTask,
            tag: "prog-quota",
            ordinal: 6,
            plan: { mode: "quota_after", failAtStep: 27, maxSteps: 35 },
          });
          expect(quotaTurn.terminals).toHaveLength(1);
          expect(quotaTurn.turnStreams).toHaveLength(27);
          expect(quotaTurn.terminal?.type === "turn.terminal" && quotaTurn.terminal.status).toBe(
            "failed",
          );
          if (
            quotaTurn.terminal?.type === "turn.terminal" &&
            quotaTurn.terminal.status === "failed"
          ) {
            expect(quotaTurn.terminal.failure.class).toBe("usage_limit");
            expect(quotaTurn.terminal.failure.code).toBe("quota_exceeded");
          }

          const postQuotaContinue = yield* runTurn({
            text: "Continue",
            tag: "prog-quota-continue",
            ordinal: 7,
            plan: { mode: "complete_once", replyText: "No stale recovery after quota." },
          });
          expect(JSON.stringify(postQuotaContinue.turnStreams[0]!.contents)).not.toContain(
            quotaTask,
          );

          // 6. Real local spend budget limit past 25 blocks dispatch with spend_limit_exceeded.
          let budgetToolsDone = 0;
          let budgetTightened = false;
          let releaseBudgetGate!: () => void;
          const budgetGatePromise = new Promise<void>((resolve) => {
            releaseBudgetGate = resolve;
          });
          const budgetTurn = yield* runTurn({
            text: "Budget-limited task past 25 rounds.",
            tag: "prog-budget",
            ordinal: 8,
            plan: {
              mode: "distinct_reads",
              totalToolRounds: 35,
              finalReply: "Should be blocked by budget.",
            },
            gate: { afterStreamStep: 26, promise: budgetGatePromise },
            onEvent: (event) =>
              Effect.gen(function* () {
                if (
                  event.type === "turn_item.updated" &&
                  event.turnItem.type === "dynamic_tool" &&
                  event.turnItem.status === "completed"
                ) {
                  budgetToolsDone += 1;
                  if (budgetToolsDone === 26 && !budgetTightened) {
                    budgetTightened = true;
                    yield* serverSettings
                      .updateSettings({
                        geminiApiBudget: {
                          monthlySpendLimitMicroUsd: 1,
                          billingPeriodAnchorDay: 1,
                          maxConcurrentRequests: 4,
                          maxOutputTokens: 4_096,
                        },
                      })
                      .pipe(Effect.orDie);
                    releaseBudgetGate();
                  }
                }
              }),
          });
          expect(budgetTurn.terminals).toHaveLength(1);
          expect(budgetTurn.turnCounts).toHaveLength(27);
          expect(budgetTurn.turnStreams).toHaveLength(26);
          expect(budgetTurn.terminal?.type === "turn.terminal" && budgetTurn.terminal.status).toBe(
            "failed",
          );
          if (
            budgetTurn.terminal?.type === "turn.terminal" &&
            budgetTurn.terminal.status === "failed"
          ) {
            expect(budgetTurn.terminal.failure.class).toBe("usage_limit");
            expect(budgetTurn.terminal.failure.code).toBe("spend_limit_exceeded");
          }
        }).pipe(Effect.provide(layer), Effect.provideService(GeminiTestTransport, transport));
      }),
  );

  effectIt.effect(
    "executes two Gemini run_command calls in Full Access without approval events via real OpenAICommandHostLive, and honors live downgrade, live upgrade, ceiling, missing authority, and supervised MCP denial",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const workspaceDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-gemini-fa-cmd-" });
          const instanceId = ProviderInstanceId.make("vertex-primary");
          const threadId = ThreadId.make("thread:gemini-fa-cmd");
          const projectId = ProjectId.make("proj:gemini-fa-cmd");
          const mcpToken = "ec-gemini-live-mcp-token";
          const mcpProviderSessionId = "11111111-2222-4333-8444-555555555555";
          const now = DateTime.makeUnsafe("2026-12-16T00:00:00.000Z");

          let liveAuthority: OpenAIThreadAuthority = {
            threadId,
            projectId,
            deleted: false,
            runtimeMode: "full-access",
            interactionMode: "default",
            worktreePath: null,
            isSubagent: false,
            isLinkedEnvironment: false,
            isIsolatedWorkspace: false,
            workspaceRoot: workspaceDir,
            delegatedRoles: [],
            isIndependentReviewer: false,
          };
          let currentProviderThread: OrchestrationV2ProviderThread | undefined;
          let currentRun: OrchestrationV2Run | undefined;
          let currentThread: OrchestrationV2AppThread = {
            createdBy: "user",
            creationSource: "web",
            id: threadId,
            projectId,
            title: TrimmedNonEmptyString.make("Gemini Full Access Command Thread"),
            providerInstanceId: instanceId,
            modelSelection: { instanceId, model: "gemini-3.5-flash" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: {
              rootThreadId: threadId,
              parentThreadId: null,
              relationshipToParent: null,
            },
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          };

          const streamBodies: Array<Record<string, unknown>> = [];
          let activeScenario:
            | "two_commands"
            | "mid_turn_downgrade"
            | "mid_turn_upgrade"
            | "forged_under_ceiling"
            | "forged_no_authority"
            | "supervised_mcp_decline" = "two_commands";
          let scenarioStep = 0;

          const fakeMcp = yield* startFakeMcpServer((name) => {
            if (activeScenario === "mid_turn_upgrade" && name === "ec_ws_read") {
              liveAuthority = { ...liveAuthority, runtimeMode: "full-access" };
              currentThread = { ...currentThread, runtimeMode: "full-access" };
              return "mcp-read-ok";
            }
            return "mcp-edit-applied";
          });

          const transport: GeminiTestTransportService = {
            getAccessToken: () => "ya29.gemini-fa-token",
            fetch: async (urlInput, init) => {
              const url = String(urlInput);
              const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
              if (url.endsWith(":countTokens")) {
                return new Response(JSON.stringify({ totalTokens: 64 }), { status: 200 });
              }
              if (!url.includes(":streamGenerateContent?alt=sse")) {
                return new Response("not found", { status: 404 });
              }
              streamBodies.push(body);
              scenarioStep += 1;

              const makeModelResponse = (parts: ReadonlyArray<Record<string, unknown>>): Response =>
                new Response(
                  makeSseStream([
                    {
                      responseId: `resp_${activeScenario}_${scenarioStep}`,
                      candidates: [
                        {
                          content: { role: "model", parts },
                          finishReason: "STOP",
                        },
                      ],
                      usageMetadata: {
                        promptTokenCount: 64,
                        cachedContentTokenCount: 0,
                        candidatesTokenCount: 32,
                        thoughtsTokenCount: 0,
                      },
                    },
                  ]),
                  { status: 200, headers: { "Content-Type": "text/event-stream" } },
                );

              if (activeScenario === "two_commands") {
                if (scenarioStep === 1) {
                  return makeModelResponse([
                    {
                      functionCall: {
                        id: "cmd-call-1",
                        name: "run_command",
                        args: {
                          command: process.execPath,
                          args: ["-e", "console.log('gemini-cmd-one')"],
                        },
                      },
                    },
                  ]);
                }
                if (scenarioStep === 2) {
                  return makeModelResponse([
                    {
                      functionCall: {
                        id: "cmd-call-2",
                        name: "run_command",
                        args: {
                          command: process.execPath,
                          args: ["-e", "console.log('gemini-cmd-two')"],
                        },
                      },
                    },
                  ]);
                }
                return makeModelResponse([{ text: "Both local commands completed." }]);
              }

              if (activeScenario === "mid_turn_downgrade") {
                if (scenarioStep === 1) {
                  return makeModelResponse([
                    {
                      functionCall: {
                        id: "dg-call-1",
                        name: "run_command",
                        args: {
                          command: process.execPath,
                          args: ["-e", "console.log('before-downgrade')"],
                        },
                      },
                    },
                  ]);
                }
                if (scenarioStep === 2) {
                  // Downgrade live authority before the second command executes.
                  liveAuthority = { ...liveAuthority, runtimeMode: "approval-required" };
                  currentThread = { ...currentThread, runtimeMode: "approval-required" };
                  return makeModelResponse([
                    {
                      functionCall: {
                        id: "dg-call-2",
                        name: "run_command",
                        args: {
                          command: process.execPath,
                          args: ["-e", "console.log('must-not-run')"],
                        },
                      },
                    },
                  ]);
                }
                return makeModelResponse([{ text: "Stopped after downgrade." }]);
              }

              if (activeScenario === "mid_turn_upgrade") {
                if (scenarioStep === 1) {
                  return makeModelResponse([
                    {
                      functionCall: {
                        id: "ug-read-1",
                        name: "ec_ws_read",
                        args: { path: "src/app.ts" },
                      },
                    },
                  ]);
                }
                if (scenarioStep === 2) {
                  return makeModelResponse([
                    {
                      functionCall: {
                        id: "ug-cmd-1",
                        name: "run_command",
                        args: {
                          command: process.execPath,
                          args: ["-e", "console.log('after-upgrade')"],
                        },
                      },
                    },
                  ]);
                }
                if (scenarioStep === 3) {
                  return makeModelResponse([
                    {
                      functionCall: {
                        id: "ug-edit-1",
                        name: "ec_ws_replace",
                        args: { path: "src/app.ts", oldText: "a", newText: "b" },
                      },
                    },
                  ]);
                }
                return makeModelResponse([{ text: "Completed after upgrade." }]);
              }

              if (
                activeScenario === "forged_under_ceiling" ||
                activeScenario === "forged_no_authority"
              ) {
                if (scenarioStep === 1) {
                  return makeModelResponse([
                    {
                      functionCall: {
                        id: "forged-cmd-1",
                        name: "run_command",
                        args: {
                          command: process.execPath,
                          args: ["-e", "console.log('must-not-execute')"],
                        },
                      },
                    },
                  ]);
                }
                return makeModelResponse([{ text: "Blocked by policy." }]);
              }

              // supervised_mcp_decline
              if (scenarioStep === 1) {
                return makeModelResponse([
                  {
                    functionCall: {
                      id: "edit-call-1",
                      name: "ec_ws_replace",
                      args: { path: "src/app.ts", oldText: "a", newText: "b" },
                    },
                  },
                ]);
              }
              return makeModelResponse([{ text: "Edit declined." }]);
            },
          };

          const settingsLayer = makeSettingsLayer({
            ...DEFAULT_SERVER_SETTINGS,
            geminiApiBudget: {
              monthlySpendLimitMicroUsd: 5_000_000,
              billingPeriodAnchorDay: 1,
              maxConcurrentRequests: 2,
              maxOutputTokens: 4_096,
            },
          });

          const projectionsLayer = Layer.mock(ProjectionStore.ProjectionStoreV2)({
            findThread: () => Effect.sync(() => currentThread),
            getRun: () => Effect.sync(() => currentRun),
            getThreadRecords: ((_tid, _fields, filter) =>
              Effect.sync(() => {
                const list = currentProviderThread ? [currentProviderThread] : [];
                const ids = filter?.providerThreadIds;
                return {
                  providerThreads: ids ? list.filter((pt) => ids.includes(pt.id)) : list,
                };
              })) as ProjectionStore.ProjectionStoreV2Shape["getThreadRecords"],
          });
          const projectStoreLayer = Layer.mock(ProjectStore.ProjectStoreV2)({
            get: () =>
              Effect.succeedSome({
                projectId,
                title: "Gemini Local Cmd Workspace",
                hasCustomTitle: false,
                workspaceRoot: workspaceDir,
                defaultModelSelection: null,
                defaultThreadEnvMode: null,
                autoPull: false,
                faviconPath: null,
                projectIcon: null,
                scripts: [],
                pinnedAt: null,
                archivedAt: null,
                createdAt: "2026-12-16T00:00:00.000Z" as never,
                updatedAt: "2026-12-16T00:00:00.000Z" as never,
                deletedAt: null,
              }),
          });
          const mcpRegistryLayer = Layer.mock(McpSessionRegistry.McpSessionRegistry)({
            resolve: (token) =>
              Effect.sync(() =>
                token === mcpToken
                  ? {
                      environmentId: EnvironmentId.make("env-local"),
                      thread: {
                        threadId,
                        providerInstanceId: instanceId,
                        providerSessionId: mcpProviderSessionId,
                      },
                      client: undefined,
                      issuedAt: 1,
                      requestNamespace: "test",
                      capabilities: new Set(["orchestration"] as const),
                    }
                  : undefined,
              ),
          });
          const commandHostLayer = OpenAICommandHostLive.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                projectionsLayer,
                projectStoreLayer,
                mcpRegistryLayer,
                NodeServices.layer,
              ),
            ),
          );
          const providerHostLayer = Layer.succeed(OpenAIProviderHost, {
            resolveThreadIdentity: () => Effect.succeed({ threadId, projectId }),
            resolveThreadAuthority: () => Effect.sync(() => liveAuthority),
          });

          const buildLayer = (includeProviderHost: boolean) => {
            const base = Layer.mergeAll(
              Sqlite.layerMemory,
              settingsLayer,
              NodeCrypto.layer,
              NodeServices.layer,
              McpProviderSessions.layer,
              commandHostLayer,
              ...(includeProviderHost ? [providerHostLayer] : []),
              TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
            );
            return GeminiAccountingServer.layerLive.pipe(Layer.provideMerge(base));
          };

          const runScenario = (options: {
            readonly scenario: typeof activeScenario;
            readonly runId: string;
            readonly attemptId: string;
            readonly ordinal: number;
            readonly runtimeMode: "approval-required" | "full-access";
            readonly maxRuntimeMode?: "auto-accept-edits";
            readonly includeProviderHost?: boolean;
          }) =>
            Effect.gen(function* () {
              activeScenario = options.scenario;
              scenarioStep = 0;
              const startBodyIdx = streamBodies.length;

              const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
              yield* mcpSessions.set({
                environmentId: EnvironmentId.make("env-local"),
                threadId,
                providerInstanceId: instanceId,
                providerSessionId: mcpProviderSessionId,
                endpoint: fakeMcp.url,
                authorizationHeader: `Bearer ${mcpToken}`,
                browserToolsAvailable: false,
              });

              const instance = yield* GeminiDriver.create({
                instanceId,
                displayName: "Vertex Primary",
                enabled: true,
                environment: [],
                config: { enabled: true, authMode: "adc", gcpProjectId: "coding-proj-42" },
              });
              const runtime = yield* instance.orchestrationAdapter.openSession({
                providerSessionId: ProviderSessionId.make(`sess:${options.runId}`),
                threadId,
                modelSelection: { instanceId, model: "gemini-3.5-flash" },
                runtimePolicy: {
                  runtimeMode: options.runtimeMode,
                  ...(options.maxRuntimeMode ? { maxRuntimeMode: options.maxRuntimeMode } : {}),
                  interactionMode: "default",
                  cwd: workspaceDir,
                },
              });
              const providerThread = yield* runtime.ensureThread({
                threadId,
                modelSelection: { instanceId, model: "gemini-3.5-flash" },
                runtimePolicy: {
                  runtimeMode: options.runtimeMode,
                  ...(options.maxRuntimeMode ? { maxRuntimeMode: options.maxRuntimeMode } : {}),
                  interactionMode: "default",
                  cwd: workspaceDir,
                },
              });

              const runId = RunId.make(options.runId);
              const attemptId = RunAttemptId.make(options.attemptId);
              currentProviderThread = { ...providerThread, driver: GEMINI_DRIVER_KIND };
              currentThread = {
                ...currentThread,
                runtimeMode: options.runtimeMode,
                activeProviderThreadId: providerThread.id,
              };
              currentRun = {
                id: runId,
                threadId,
                ordinal: PositiveInt.make(options.ordinal),
                providerInstanceId: instanceId,
                modelSelection: { instanceId, model: "gemini-3.5-flash" },
                providerThreadId: providerThread.id,
                userMessageId: MessageId.make(`msg:${options.runId}`),
                rootNodeId: NodeId.make(`node:${options.runId}`),
                activeAttemptId: attemptId,
                status: "running",
                requestedAt: now,
                startedAt: now,
                completedAt: null,
                checkpointId: null,
                contextHandoffId: null,
              };

              const seenApprovalRequests: Array<string> = [];
              const eventsFiber = yield* Effect.forkChild(
                collectUntilTerminal(runtime, (event) =>
                  Effect.gen(function* () {
                    if (
                      event.type === "runtime_request.updated" &&
                      event.runtimeRequest.status === "pending"
                    ) {
                      seenApprovalRequests.push(event.runtimeRequest.kind);
                      yield* runtime.respondToRuntimeRequest({
                        requestId: event.runtimeRequest.id,
                        decision: "decline",
                      });
                    }
                  }),
                ),
              );

              yield* runtime.startTurn(
                makeTurnInput({
                  threadId,
                  providerThread,
                  instanceId,
                  model: "gemini-3.5-flash",
                  text: `Run scenario ${options.scenario}`,
                  runId,
                  attemptId,
                  runOrdinal: options.ordinal,
                  runtimeMode: options.runtimeMode,
                  ...(options.maxRuntimeMode ? { maxRuntimeMode: options.maxRuntimeMode } : {}),
                  projectId,
                  cwd: workspaceDir,
                }),
              );

              const events = yield* Fiber.join(eventsFiber);
              return {
                events,
                seenApprovalRequests,
                bodies: streamBodies.slice(startBodyIdx),
              };
            }).pipe(
              Effect.provide(buildLayer(options.includeProviderHost ?? true)),
              Effect.provideService(GeminiTestTransport, transport),
            );

          // 1) Eligible Full Access Gemini root executes two harmless run_command calls with zero approvals.
          const twoCmds = yield* runScenario({
            scenario: "two_commands",
            runId: "run:fa-two-cmds",
            attemptId: "attempt:fa-two-cmds",
            ordinal: 1,
            runtimeMode: "full-access",
          });
          const twoCmdsTerminal = twoCmds.events.find((e) => e.type === "turn.terminal");
          expect(twoCmdsTerminal?.type === "turn.terminal" && twoCmdsTerminal.status).toBe(
            "completed",
          );
          expect(twoCmds.seenApprovalRequests).toEqual([]);
          expect(
            twoCmds.events.filter(
              (e) =>
                e.type === "runtime_request.updated" ||
                (e.type === "node.updated" && e.node.kind === "approval_request") ||
                (e.type === "turn_item.updated" && e.turnItem.type === "approval_request"),
            ),
          ).toEqual([]);

          const completedCommands = twoCmds.events.filter(
            (e) =>
              e.type === "turn_item.updated" &&
              e.turnItem.type === "command_execution" &&
              e.turnItem.status === "completed",
          );
          expect(completedCommands).toHaveLength(2);
          const commandOutputs = completedCommands.map((e) =>
            e.type === "turn_item.updated" && e.turnItem.type === "command_execution"
              ? { exitCode: e.turnItem.exitCode, output: e.turnItem.output }
              : null,
          );
          expect(commandOutputs[0]?.exitCode).toBe(0);
          expect(commandOutputs[0]?.output).toContain("gemini-cmd-one");
          expect(commandOutputs[1]?.exitCode).toBe(0);
          expect(commandOutputs[1]?.output).toContain("gemini-cmd-two");

          const finalAssistant = twoCmds.events.findLast(
            (e) => e.type === "message.updated" && e.message.role === "assistant",
          );
          expect(
            finalAssistant?.type === "message.updated" ? finalAssistant.message.text : "",
          ).toBe("Both local commands completed.");

          // Verify native declaration does not claim explicit one-shot consent is required.
          const declaredTools = (
            twoCmds.bodies[0]?.tools as ReadonlyArray<{
              readonly functionDeclarations?: ReadonlyArray<{
                readonly name: string;
                readonly description?: string;
              }>;
            }>
          )?.[0]?.functionDeclarations;
          const runCmdDecl = declaredTools?.find((d) => d.name === "run_command");
          expect(runCmdDecl).toBeDefined();
          expect(runCmdDecl?.description?.toLowerCase()).not.toContain("one-shot");

          // 2) Live downgrade mid-turn executes the first command and denies the second with zero approvals.
          const downgrade = yield* runScenario({
            scenario: "mid_turn_downgrade",
            runId: "run:fa-downgrade",
            attemptId: "attempt:fa-downgrade",
            ordinal: 2,
            runtimeMode: "full-access",
          });
          expect(downgrade.seenApprovalRequests).toEqual([]);
          const downgradeCmdItems = downgrade.events.filter(
            (e) =>
              e.type === "turn_item.updated" &&
              e.turnItem.type === "command_execution" &&
              e.turnItem.status !== "running",
          );
          expect(downgradeCmdItems).toHaveLength(2);
          expect(
            downgradeCmdItems[0]?.type === "turn_item.updated" &&
              downgradeCmdItems[0].turnItem.status,
          ).toBe("completed");
          expect(
            downgradeCmdItems[1]?.type === "turn_item.updated" &&
              downgradeCmdItems[1].turnItem.status,
          ).toBe("cancelled");
          expect(
            downgradeCmdItems[1]?.type === "turn_item.updated" &&
              downgradeCmdItems[1].turnItem.type === "command_execution"
              ? downgradeCmdItems[1].turnItem.output
              : "",
          ).toContain("denied");

          // 2b) Live upgrade mid-turn (supervised -> full-access during read) exposes & runs run_command and allows ec_ws_replace with zero approvals.
          liveAuthority = { ...liveAuthority, runtimeMode: "approval-required" };
          currentThread = { ...currentThread, runtimeMode: "approval-required" };
          const upgradeMcpCallsBefore = fakeMcp.toolCalls.length;
          const upgrade = yield* runScenario({
            scenario: "mid_turn_upgrade",
            runId: "run:fa-upgrade",
            attemptId: "attempt:fa-upgrade",
            ordinal: 6,
            runtimeMode: "approval-required",
          });
          expect(upgrade.seenApprovalRequests).toEqual([]);
          const upgradeRound1Decls = (
            upgrade.bodies[0]?.tools as ReadonlyArray<{
              readonly functionDeclarations?: ReadonlyArray<{ readonly name: string }>;
            }>
          )?.[0]?.functionDeclarations;
          const upgradeRound2Decls = (
            upgrade.bodies[1]?.tools as ReadonlyArray<{
              readonly functionDeclarations?: ReadonlyArray<{ readonly name: string }>;
            }>
          )?.[0]?.functionDeclarations;
          expect(upgradeRound1Decls?.some((d) => d.name === "run_command")).toBe(false);
          expect(upgradeRound2Decls?.some((d) => d.name === "run_command")).toBe(true);
          const upgradeCmdItem = upgrade.events.find(
            (e) =>
              e.type === "turn_item.updated" &&
              e.turnItem.type === "command_execution" &&
              e.turnItem.status !== "running",
          );
          expect(
            upgradeCmdItem?.type === "turn_item.updated" && upgradeCmdItem.turnItem.status,
          ).toBe("completed");
          expect(
            upgradeCmdItem?.type === "turn_item.updated" &&
              upgradeCmdItem.turnItem.type === "command_execution"
              ? {
                  exitCode: upgradeCmdItem.turnItem.exitCode,
                  output: upgradeCmdItem.turnItem.output,
                }
              : null,
          ).toEqual(
            expect.objectContaining({
              exitCode: 0,
              output: expect.stringContaining("after-upgrade"),
            }),
          );
          expect(fakeMcp.toolCalls.slice(upgradeMcpCallsBefore).map((call) => call.name)).toEqual([
            "ec_ws_read",
            "ec_ws_replace",
          ]);
          const upgradeEditItem = upgrade.events.find(
            (e) =>
              e.type === "turn_item.updated" &&
              e.turnItem.type === "dynamic_tool" &&
              e.turnItem.toolName === "ec_ws_replace" &&
              e.turnItem.status !== "running",
          );
          expect(
            upgradeEditItem?.type === "turn_item.updated" && upgradeEditItem.turnItem.status,
          ).toBe("completed");

          // Reset live authority to full-access for ceiling & missing-authority checks.
          liveAuthority = { ...liveAuthority, runtimeMode: "full-access" };
          currentThread = { ...currentThread, runtimeMode: "full-access" };

          // 3) Managed ceiling (maxRuntimeMode: auto-accept-edits) omits run_command and denies forged calls.
          const ceiling = yield* runScenario({
            scenario: "forged_under_ceiling",
            runId: "run:fa-ceiling",
            attemptId: "attempt:fa-ceiling",
            ordinal: 3,
            runtimeMode: "full-access",
            maxRuntimeMode: "auto-accept-edits",
          });
          expect(ceiling.seenApprovalRequests).toEqual([]);
          const ceilingDecls = (
            ceiling.bodies[0]?.tools as ReadonlyArray<{
              readonly functionDeclarations?: ReadonlyArray<{ readonly name: string }>;
            }>
          )?.[0]?.functionDeclarations;
          expect(ceilingDecls?.some((d) => d.name === "run_command")).toBe(false);
          const ceilingCmd = ceiling.events.find(
            (e) => e.type === "turn_item.updated" && e.turnItem.type === "command_execution",
          );
          expect(ceilingCmd?.type === "turn_item.updated" && ceilingCmd.turnItem.status).toBe(
            "cancelled",
          );

          // 4) Missing live authority omits run_command and denies forged calls.
          const noAuth = yield* runScenario({
            scenario: "forged_no_authority",
            runId: "run:fa-no-auth",
            attemptId: "attempt:fa-no-auth",
            ordinal: 4,
            runtimeMode: "full-access",
            includeProviderHost: false,
          });
          expect(noAuth.seenApprovalRequests).toEqual([]);
          const noAuthDecls = (
            noAuth.bodies[0]?.tools as ReadonlyArray<{
              readonly functionDeclarations?: ReadonlyArray<{ readonly name: string }>;
            }>
          )?.[0]?.functionDeclarations;
          expect(noAuthDecls?.some((d) => d.name === "run_command")).toBe(false);
          const noAuthCmd = noAuth.events.find(
            (e) => e.type === "turn_item.updated" && e.turnItem.type === "command_execution",
          );
          expect(noAuthCmd?.type === "turn_item.updated" && noAuthCmd.turnItem.status).toBe(
            "cancelled",
          );

          // 5) Supervised MCP approval & denial remain intact in approval-required mode.
          liveAuthority = { ...liveAuthority, runtimeMode: "approval-required" };
          const mcpCallsBefore = fakeMcp.toolCalls.length;
          const supervisedDecline = yield* runScenario({
            scenario: "supervised_mcp_decline",
            runId: "run:supervised-decline",
            attemptId: "attempt:supervised-decline",
            ordinal: 5,
            runtimeMode: "approval-required",
          });
          expect(supervisedDecline.seenApprovalRequests).toEqual(["file-change"]);
          expect(fakeMcp.toolCalls.length).toBe(mcpCallsBefore);
          const declinedTool = supervisedDecline.events.find(
            (e) => e.type === "turn_item.updated" && e.turnItem.type === "dynamic_tool",
          );
          expect(declinedTool?.type === "turn_item.updated" && declinedTool.turnItem.status).toBe(
            "cancelled",
          );

          // 6) Policy matrix denies run_command in plan, linked, isolated, delegated, and reviewer contexts.
          const restrictedCases = [
            { interactionMode: "plan" as const },
            { isLinkedEnvironment: true },
            { isIsolatedWorkspace: true },
            { subagent: true },
            { delegatedRole: "reviewer" },
            { runtimeMode: "auto-accept-edits" as const },
          ];
          for (const overrides of restrictedCases) {
            const policy = {
              runtimeMode: "full-access" as const,
              interactionMode: "default" as const,
              subagent: false,
              hasCommandHost: true,
              ...overrides,
            };
            expect(
              authorizeGeminiToolExecution({
                toolName: "run_command",
                mcpCatalog: [],
                policy,
              }).decision,
            ).toBe("deny");
            expect(buildAuthorizedGeminiTools({ mcpCatalog: [], policy })).toEqual([]);
          }
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );
});
