// @effect-diagnostics nodeBuiltinImport:off -- Loopback HTTP server for offline MCP tool test.
import * as NodeHttp from "node:http";

import {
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
  type ServerProvider,
  type ServerSettings,
} from "@egresscode/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as McpProviderSessions from "@egresscode/provider-core/server/McpProviderSessions";
import type * as ProviderAdapter from "@egresscode/provider-core/server/ProviderAdapter";
import { OpenAIAccounting } from "@egresscode/provider-openai/server";
import * as TestProviderHost from "@egresscode/provider-testing/TestProviderHost";
import { it as effectIt } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { describe, expect } from "vite-plus/test";

import * as Sqlite from "../persistence/Sqlite.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as GeminiAccountingServer from "../usage/GeminiAccounting.ts";
import * as OpenAIAccountingServer from "../usage/OpenAIAccounting.ts";
import { GeminiDriver } from "./Drivers/GeminiDriver.ts";
import {
  buildVertexCountTokensUrl,
  buildVertexStreamGenerateContentUrl,
  GeminiTestTransport,
  type GeminiTestTransportService,
} from "./GeminiVertexClient.ts";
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
}): Parameters<ProviderAdapter.ProviderAdapterV2SessionRuntime["startTurn"]>[0] => ({
  threadId: input.threadId,
  appThread: {
    createdBy: "user",
    creationSource: "web",
    id: input.threadId,
    projectId: ProjectId.make("proj:gemini-test"),
    title: TrimmedNonEmptyString.make("Gemini test thread"),
    providerInstanceId: input.instanceId,
    modelSelection: {
      instanceId: input.instanceId,
      model: input.model,
    },
    runtimeMode: input.runtimeMode ?? "approval-required",
    interactionMode: "default",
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
    interactionMode: "default",
    cwd: "/workspace",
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
          Effect.provide(TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer))),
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
          TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
        );

        const snap = yield* Effect.gen(function* () {
          const instance = yield* GeminiDriver.create({
            instanceId: ProviderInstanceId.make("gemini-prod"),
            displayName: "Gemini Prod",
            enabled: true,
            environment: [],
            config: { enabled: true, gcpProjectId: "acme-prod-123" },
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
            config: { enabled: true, gcpProjectId: "acme-prod-123" },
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
          TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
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
            config: { enabled: true, gcpProjectId: "billing-proj-99" },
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
          TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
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
            config: { enabled: true, gcpProjectId: "coding-proj-42" },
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
          TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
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
            config: { enabled: true, gcpProjectId: "cancel-proj-1" },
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
          TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
        );

        const result = yield* Effect.gen(function* () {
          const instance = yield* GeminiDriver.create({
            instanceId: ProviderInstanceId.make("gemini-all-404"),
            displayName: undefined,
            enabled: true,
            environment: [],
            config: { enabled: true, gcpProjectId: "missing-gcp-proj-404" },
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
          TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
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
            config: { enabled: true, gcpProjectId: "boundary-proj-1" },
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
          TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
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
            config: { enabled: true, gcpProjectId: "finish-proj-1" },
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
          TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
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
            config: { enabled: true, gcpProjectId: "presend-proj-1" },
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
});
