// @effect-diagnostics nodeBuiltinImport:off -- Test fixture runs loopback Node HTTP/SSE servers for official SDK and MCP.
import * as NodeHttp from "node:http";
import { assert, describe, it } from "@effect/vitest";
import {
  CheckpointId,
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
  type OrchestrationV2AppThread,
  type ProviderApprovalDecision,
} from "@egresscode/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as IdAllocator from "@egresscode/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@egresscode/provider-core/server/McpProviderSessions";
import type * as ProviderAdapter from "@egresscode/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@egresscode/provider-core/server/ProviderHost";
import * as TestProviderHost from "@egresscode/provider-testing/TestProviderHost";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import {
  formatOpenAIBudgetPolicyFingerprint,
  OpenAIAccounting,
  OpenAIGateError,
  type OpenAIAccountingService,
  type OpenAIRequestQuote,
  type OpenAIReservation,
  type OpenAISettlement,
  type OpenAISpendSnapshot,
} from "./accounting.ts";
import { makeOpenAIAdapterV2 } from "./adapter.ts";
import { getOpenAIModelProfile } from "./catalog.ts";
import { OpenAICommandHost, type OpenAICommandRunInput } from "./commandHost.ts";
import { makeOpenAIDriver, OPENAI_PROVIDER_CAPABILITIES_V2 } from "./driver.ts";
import {
  collectUnresolvedInterruptedToolCalls,
  layerInMemoryOpenAIHistoryStore,
  OpenAIHistoryStore,
  type OpenAIHistoryStoreService,
} from "./history.ts";
import { OPENAI_MCP_PROTOCOL_VERSION } from "./mcp.ts";
import {
  calculateOpenAIReservationUpperBound,
  calculateOpenAIUsageCost,
  normalizeOpenAIUsageTokens,
  snapshotOpenAIModelRates,
} from "./pricing.ts";
import {
  OpenAIProviderHost,
  OpenAIProviderHostError,
  type OpenAIProviderHostService,
  type OpenAIThreadAuthority,
} from "./providerHost.ts";
import { OpenAISdkTestTransport } from "./sdk.ts";

interface RecordedAccountingCall {
  readonly kind: "reserve" | "settle";
  readonly requestId: string;
  readonly quote?: OpenAIRequestQuote;
  readonly settlement?: OpenAISettlement;
}

function makeFakeAccountingService(options?: {
  readonly monthlyLimitMicroUsd?: number;
  readonly maxOutputTokens?: number;
}): {
  readonly service: OpenAIAccountingService;
  readonly calls: Array<RecordedAccountingCall>;
  readonly reservations: Map<string, OpenAIReservation>;
  readonly settlements: Map<string, OpenAISettlement>;
} {
  const limit = options?.monthlyLimitMicroUsd ?? 50_000_000;
  const maxOutputTokens = options?.maxOutputTokens ?? 16_384;
  const calls: Array<RecordedAccountingCall> = [];
  const reservations = new Map<string, OpenAIReservation>();
  const settlements = new Map<string, OpenAISettlement>();
  let settledSpendMicroUsd = 0;
  let activeReservedMicroUsd = 0;
  let unresolvedHoldMicroUsd = 0;
  let activeConcurrentRequests = 0;
  const fingerprint = formatOpenAIBudgetPolicyFingerprint({
    monthlySpendLimitMicroUsd: limit,
    billingPeriodAnchorDay: 1,
    maxConcurrentRequests: 4,
    maxOutputTokens,
  });

  const makeSnapshot = (): OpenAISpendSnapshot => ({
    scope: "application",
    checkedAt: "2026-12-15T00:00:00.000Z",
    periodStartAt: "2026-12-01T00:00:00.000Z",
    periodEndAt: "2027-01-01T00:00:00.000Z",
    periodStartMs: Date.parse("2026-12-01T00:00:00.000Z"),
    periodEndMs: Date.parse("2027-01-01T00:00:00.000Z"),
    anchorDay: 1,
    policyFingerprint: fingerprint,
    monthlySpendLimitMicroUsd: limit,
    settledSpendMicroUsd,
    activeReservedMicroUsd,
    unresolvedHoldMicroUsd,
    totalCommittedMicroUsd: settledSpendMicroUsd + activeReservedMicroUsd + unresolvedHoldMicroUsd,
    remainingMicroUsd: Math.max(
      0,
      limit - (settledSpendMicroUsd + activeReservedMicroUsd + unresolvedHoldMicroUsd),
    ),
    activeConcurrentRequests,
    maxConcurrentRequests: 4,
    maxOutputTokens,
    unresolvedRequestCount: [...settlements.values()].filter((s) => s.kind === "unresolved_hold")
      .length,
    blockedByZeroCap: limit === 0,
    isLocalEstimateOnly: true,
  });

  const service: OpenAIAccountingService = {
    snapshot: () => Effect.sync(makeSnapshot),
    reserve: (quote) =>
      Effect.gen(function* () {
        if (reservations.has(quote.requestId)) {
          return yield* new OpenAIGateError({
            code: "duplicate_reservation_conflict",
            detail: `Duplicate reservation for request ${quote.requestId}.`,
          });
        }
        const profile = getOpenAIModelProfile(quote.modelId);
        if (!profile) {
          return yield* new OpenAIGateError({
            code: "unknown_model_pricing",
            detail: `Unknown model ${quote.modelId}`,
          });
        }
        const rates = snapshotOpenAIModelRates(profile);
        const enforcedMaxOutputTokens = Math.min(
          quote.requestedMaxOutputTokens ?? profile.maxOutputTokens,
          maxOutputTokens,
          profile.maxOutputTokens,
        );
        const ttl = quote.worstCaseCacheWriteTtl ?? "30m";
        const upperBound = calculateOpenAIReservationUpperBound({
          rates,
          countedInputTokens: quote.countedInputTokens,
          maxOutputTokens: enforcedMaxOutputTokens,
          worstCaseCacheWriteTtl: ttl,
        }).totalMicroUsd;
        const snap = makeSnapshot();
        if (snap.totalCommittedMicroUsd + upperBound > limit) {
          return yield* new OpenAIGateError({
            code: "spend_limit_exceeded",
            detail: "Local spend cap exceeded.",
            snapshot: snap,
          });
        }
        const reservation: OpenAIReservation = {
          requestId: quote.requestId,
          status: "reserved",
          reservedUpperBoundMicroUsd: upperBound,
          enforcedMaxOutputTokens,
          countedInputTokens: quote.countedInputTokens,
          worstCaseCacheWriteTtl: ttl,
          periodStartAt: snap.periodStartAt,
          periodEndAt: snap.periodEndAt,
          periodStartMs: snap.periodStartMs,
          periodEndMs: snap.periodEndMs,
          policyFingerprint: fingerprint,
          rateSnapshot: rates,
        };
        activeReservedMicroUsd += upperBound;
        activeConcurrentRequests += 1;
        reservations.set(quote.requestId, reservation);
        calls.push({ kind: "reserve", requestId: quote.requestId, quote });
        return reservation;
      }),
    settle: (requestId, outcome) =>
      Effect.sync(() => {
        const reservation = reservations.get(requestId);
        if (reservation) {
          activeReservedMicroUsd = Math.max(
            0,
            activeReservedMicroUsd - reservation.reservedUpperBoundMicroUsd,
          );
          activeConcurrentRequests = Math.max(0, activeConcurrentRequests - 1);
          if (outcome.kind === "settled") {
            const normalized = normalizeOpenAIUsageTokens(outcome.usage, {
              unattributedCacheWriteTtl: reservation.worstCaseCacheWriteTtl,
            });
            if (normalized !== null) {
              const cost = calculateOpenAIUsageCost(reservation.rateSnapshot, normalized);
              settledSpendMicroUsd += cost.totalMicroUsd;
            }
          } else if (outcome.kind === "unresolved_hold") {
            unresolvedHoldMicroUsd += reservation.reservedUpperBoundMicroUsd;
          }
        }
        settlements.set(requestId, outcome);
        calls.push({ kind: "settle", requestId, settlement: outcome });
      }),
    scan: () => Effect.succeed([]),
    listAttribution: () => Effect.succeed([]),
  };

  return { service, calls, reservations, settlements };
}

interface LoopbackOpenAIRequest {
  readonly path: string;
  readonly headers: NodeHttp.IncomingHttpHeaders;
  readonly body: Record<string, unknown>;
}

const sseEvent = (event: Record<string, unknown>): string =>
  `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`;

const startLoopbackOpenAIServer = (
  onResponsesCreate: (
    req: LoopbackOpenAIRequest,
    res: NodeHttp.ServerResponse,
    callIndex: number,
  ) => void,
) =>
  Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<{
          readonly baseURL: string;
          readonly server: NodeHttp.Server;
          readonly requests: Array<LoopbackOpenAIRequest>;
        }>((resolve) => {
          const requests: Array<LoopbackOpenAIRequest> = [];
          let createCount = 0;
          const server = NodeHttp.createServer((req, res) => {
            let raw = "";
            req.on("data", (chunk) => {
              raw += String(chunk);
            });
            req.on("end", () => {
              const path = req.url ?? "";
              if (req.method === "GET" && path.endsWith("/models")) {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(
                  JSON.stringify({
                    object: "list",
                    data: [
                      { id: "gpt-6.2-sol", created: 1_700_000_000, owned_by: "openai" },
                      { id: "gpt-6-luna", created: 1_700_000_000, owned_by: "openai" },
                    ],
                  }),
                );
                return;
              }
              const parsed =
                raw.trim().length > 0 ? (JSON.parse(raw) as Record<string, unknown>) : {};
              const recorded: LoopbackOpenAIRequest = { path, headers: req.headers, body: parsed };
              requests.push(recorded);
              if (path.endsWith("/responses/input_tokens")) {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({ object: "response.input_tokens", input_tokens: 120 }));
                return;
              }
              if (path.endsWith("/responses")) {
                const idx = createCount++;
                onResponsesCreate(recorded, res, idx);
                return;
              }
              res.writeHead(404);
              res.end();
            });
          });
          server.listen(0, "127.0.0.1", () => {
            const addr = server.address();
            const port = typeof addr === "object" && addr ? addr.port : 0;
            resolve({ baseURL: `http://127.0.0.1:${port}/v1`, server, requests });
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

const startLoopbackMcpServer = (
  onToolCall: (name: string, args: Record<string, unknown>) => string,
) =>
  Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<{
          readonly endpoint: string;
          readonly server: NodeHttp.Server;
          readonly toolCalls: Array<{
            readonly name: string;
            readonly args: Record<string, unknown>;
          }>;
        }>((resolve) => {
          const toolCalls: Array<{
            readonly name: string;
            readonly args: Record<string, unknown>;
          }> = [];
          const server = NodeHttp.createServer((req, res) => {
            let raw = "";
            req.on("data", (chunk) => {
              raw += String(chunk);
            });
            req.on("end", () => {
              if (req.method === "DELETE") {
                res.writeHead(204);
                res.end();
                return;
              }
              const body =
                raw.trim().length > 0 ? (JSON.parse(raw) as Record<string, unknown>) : {};
              const id = body.id;
              const method = body.method;
              if (method === "initialize") {
                res.writeHead(200, {
                  "content-type": "application/json",
                  "mcp-session-id": "mcp-live-1",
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
              if (method === "notifications/initialized") {
                res.writeHead(202);
                res.end();
                return;
              }
              if (method === "tools/list") {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id,
                    result: {
                      tools: [
                        {
                          name: "ec_ws_read",
                          description: "Read file",
                          inputSchema: { type: "object", properties: { path: { type: "string" } } },
                        },
                        {
                          name: "ec_ws_replace",
                          description: "Edit file",
                          inputSchema: {
                            type: "object",
                            properties: {
                              path: { type: "string" },
                              old: { type: "string" },
                              new: { type: "string" },
                            },
                          },
                        },
                      ],
                    },
                  }),
                );
                return;
              }
              if (method === "tools/call") {
                const params = body.params as { name: string; arguments: Record<string, unknown> };
                toolCalls.push({ name: params.name, args: params.arguments });
                const text = onToolCall(params.name, params.arguments);
                res.writeHead(200, { "content-type": "application/json" });
                res.end(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id,
                    result: { content: [{ type: "text", text }] },
                  }),
                );
                return;
              }
              res.writeHead(404);
              res.end();
            });
          });
          server.listen(0, "127.0.0.1", () => {
            const addr = server.address();
            const port = typeof addr === "object" && addr ? addr.port : 0;
            resolve({ endpoint: `http://127.0.0.1:${port}/mcp`, server, toolCalls });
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

function makeAppThread(
  instanceId: ProviderInstanceId,
  threadId: ThreadId,
  projectId: ProjectId,
  overrides?: Partial<OrchestrationV2AppThread>,
): OrchestrationV2AppThread {
  const now = DateTime.makeUnsafe("2026-12-15T00:00:00.000Z");
  return {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId,
    title: TrimmedNonEmptyString.make("OpenAI Test Thread"),
    providerInstanceId: instanceId,
    modelSelection: { instanceId, model: "gpt-6.2-sol" },
    runtimeMode: "approval-required",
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
    ...overrides,
  };
}

function makeThreadAuthority(
  threadId: ThreadId,
  projectId: ProjectId,
  overrides?: Partial<OpenAIThreadAuthority>,
): OpenAIThreadAuthority {
  return {
    threadId,
    projectId,
    deleted: false,
    runtimeMode: "approval-required",
    interactionMode: "default",
    worktreePath: null,
    isSubagent: false,
    isLinkedEnvironment: false,
    isIsolatedWorkspace: false,
    workspaceRoot: "/workspace",
    delegatedRoles: [],
    isIndependentReviewer: false,
    ...overrides,
  };
}

function makeFakeProviderHost(
  authorities: ReadonlyMap<ThreadId, OpenAIThreadAuthority>,
): OpenAIProviderHostService {
  return {
    resolveThreadIdentity: (tid) => {
      const auth = authorities.get(tid);
      return auth
        ? Effect.succeed({ threadId: auth.threadId, projectId: auth.projectId })
        : Effect.fail(
            new OpenAIProviderHostError({
              code: "thread_not_found",
              detail: `Unknown thread ${tid}`,
            }),
          );
    },
    resolveThreadAuthority: (tid) => {
      const auth = authorities.get(tid);
      return auth
        ? Effect.succeed(auth)
        : Effect.fail(
            new OpenAIProviderHostError({
              code: "thread_not_found",
              detail: `Unknown thread ${tid}`,
            }),
          );
    },
  };
}

const seedLoopbackApiKey = (
  instanceId: ProviderInstanceId,
  apiKey: string,
  target?: { readonly organizationId?: string; readonly projectId?: string },
) =>
  Effect.gen(function* () {
    const host = yield* ProviderHost.ProviderHost;
    const credStore = yield* host.credentials("openai", instanceId);
    yield* credStore.set(
      new TextEncoder().encode(
        JSON.stringify({
          version: 1,
          apiKey,
          verifiedAt: "2026-12-15T00:00:00.000Z",
          ...(target?.organizationId ? { organizationId: target.organizationId } : {}),
          ...(target?.projectId ? { projectId: target.projectId } : {}),
        }),
      ),
    );
  });

describe("OpenAI Responses V2 adapter", () => {
  it("does not advertise unsupported capabilities", () => {
    assert.isFalse(OPENAI_PROVIDER_CAPABILITIES_V2.turns.supportsActiveSteering);
    assert.isFalse(OPENAI_PROVIDER_CAPABILITIES_V2.subagents.supportsSubagents);
    assert.isFalse(OPENAI_PROVIDER_CAPABILITIES_V2.approvals.approvalsCanOriginateFromSubagents);
    assert.isFalse(OPENAI_PROVIDER_CAPABILITIES_V2.adaptiveExecution.supportsCompaction);
    assert.isFalse(OPENAI_PROVIDER_CAPABILITIES_V2.planning.supportsStructuredQuestions);
    assert.isTrue(OPENAI_PROVIDER_CAPABILITIES_V2.streaming.streamsReasoning);
    assert.isTrue(OPENAI_PROVIDER_CAPABILITIES_V2.tools.supportsMcpTools);
  });

  it.live(
    "streams responses via official SDK with real gate, multi-tool continuation, supervised approval, one-shot command consent, distinct context vs cumulative cost, and stateless multi-turn replay across resume",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const instanceId = ProviderInstanceId.make("openai");
          const threadId = ThreadId.make("thread-oa-1");
          const projectId = ProjectId.make("proj-oa-1");
          const accounting = makeFakeAccountingService();
          const executedCommands: Array<OpenAICommandRunInput> = [];

          const openaiServer = yield* startLoopbackOpenAIServer((_req, res, callIndex) => {
            res.writeHead(200, { "content-type": "text/event-stream" });
            if (callIndex === 0) {
              // Step 0: reasoning + tool call to ec_ws_replace (requires approval in supervised mode)
              res.write(
                sseEvent({
                  type: "response.created",
                  sequence_number: 1,
                  response: { id: "resp_step_0", status: "in_progress", output: [] },
                }),
              );
              res.write(
                sseEvent({
                  type: "response.reasoning_summary_text.delta",
                  sequence_number: 2,
                  item_id: "rs_0",
                  output_index: 0,
                  summary_index: 0,
                  delta: "Checking edit target",
                }),
              );
              res.write(
                sseEvent({
                  type: "response.completed",
                  sequence_number: 3,
                  response: {
                    id: "resp_step_0",
                    status: "completed",
                    output: [
                      {
                        id: "rs_0",
                        type: "reasoning",
                        summary: [{ type: "summary_text", text: "Checking edit target" }],
                        encrypted_content: "enc_step_0",
                      },
                      {
                        id: "fc_0",
                        type: "function_call",
                        call_id: "call_edit_1",
                        name: "ec_ws_replace",
                        arguments: JSON.stringify({
                          path: "src/app.ts",
                          old: "a",
                          new: "b",
                        }),
                      },
                    ],
                    usage: {
                      input_tokens: 1_000,
                      input_tokens_details: { cached_tokens: 200 },
                      output_tokens: 300,
                      output_tokens_details: { reasoning_tokens: 100 },
                      total_tokens: 1_300,
                    },
                  },
                }),
              );
              res.end();
              return;
            }
            if (callIndex === 1) {
              // Step 1 continuation: final assistant text after tool output
              res.write(
                sseEvent({
                  type: "response.created",
                  sequence_number: 1,
                  response: { id: "resp_step_1", status: "in_progress", output: [] },
                }),
              );
              res.write(
                sseEvent({
                  type: "response.output_text.delta",
                  sequence_number: 2,
                  item_id: "msg_1",
                  output_index: 0,
                  content_index: 0,
                  delta: "Updated src/app.ts successfully.",
                }),
              );
              res.write(
                sseEvent({
                  type: "response.completed",
                  sequence_number: 3,
                  response: {
                    id: "resp_step_1",
                    status: "completed",
                    output: [
                      {
                        id: "msg_1",
                        type: "message",
                        role: "assistant",
                        status: "completed",
                        content: [
                          {
                            type: "output_text",
                            text: "Updated src/app.ts successfully.",
                            annotations: [],
                          },
                        ],
                      },
                    ],
                    usage: {
                      input_tokens: 1_500,
                      input_tokens_details: { cached_tokens: 500 },
                      output_tokens: 200,
                      output_tokens_details: { reasoning_tokens: 50 },
                      total_tokens: 1_700,
                    },
                  },
                }),
              );
              res.end();
              return;
            }
            // Turn 2 after session restart/resume: verifies stateless replay includes encrypted reasoning + call_id pair
            res.write(
              sseEvent({
                type: "response.completed",
                sequence_number: 1,
                response: {
                  id: "resp_turn_2",
                  status: "completed",
                  output: [
                    {
                      id: "msg_2",
                      type: "message",
                      role: "assistant",
                      status: "completed",
                      content: [{ type: "output_text", text: "Resumed ok.", annotations: [] }],
                    },
                  ],
                  usage: {
                    input_tokens: 2_000,
                    input_tokens_details: { cached_tokens: 0 },
                    output_tokens: 100,
                    output_tokens_details: { reasoning_tokens: 20 },
                    total_tokens: 2_100,
                  },
                },
              }),
            );
            res.end();
          });

          const mcpServer = yield* startLoopbackMcpServer((name) => `applied:${name}`);

          const host = yield* ProviderHost.ProviderHost;
          const credStore = yield* host.credentials("openai", instanceId);
          yield* credStore.set(
            new TextEncoder().encode(
              JSON.stringify({
                version: 1,
                apiKey: "sk-loopback-verified-key-000001",
                verifiedAt: "2026-12-15T00:00:00.000Z",
                verifiedOrganizationId: "org-test",
                verifiedProjectId: "proj-test",
              }),
            ),
          );

          const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
          yield* mcpSessions.set({
            environmentId: EnvironmentId.make("env-1"),
            threadId,
            providerSessionId: "mcp-cred-1",
            providerInstanceId: instanceId,
            endpoint: mcpServer.endpoint,
            authorizationHeader: "Bearer mcp-secret-token-xyz",
            browserToolsAvailable: false,
          });

          const driver = makeOpenAIDriver();
          const instance = yield* driver
            .create({
              instanceId,
              displayName: "OpenAI API",
              enabled: true,
              environment: [],
              config: { enabled: true, organizationId: "org-test", projectId: "proj-test" },
            })
            .pipe(
              Effect.provideService(OpenAISdkTestTransport, {
                baseURL: openaiServer.baseURL,
                timeoutMs: 10_000,
              }),
              Effect.provideService(OpenAIAccounting, accounting.service),
              Effect.provideService(OpenAICommandHost, {
                run: (cmdInput) =>
                  Effect.sync(() => {
                    executedCommands.push(cmdInput);
                    return {
                      exitCode: 0,
                      stdout: "ok",
                      stderr: "",
                      timedOut: false,
                      truncated: false,
                      resolvedCwd: "/workspace",
                    };
                  }),
              }),
            );

          // Discover models so gpt-6.2-sol is in active discovered catalog.
          const snap = yield* instance.snapshot.refresh;
          assert.strictEqual(snap.status, "ready");

          const session1 = yield* instance.orchestrationAdapter.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("ps-1"),
            modelSelection: { instanceId, model: "gpt-6.2-sol" },
            runtimePolicy: {
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });

          const providerThread = yield* session1.ensureThread({
            threadId,
            modelSelection: { instanceId, model: "gpt-6.2-sol" },
            runtimePolicy: {
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });

          const collected: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
          const terminalDeferred = yield* Deferred.make<ProviderAdapter.ProviderAdapterV2Event>();
          const eventFiber = yield* Stream.runForEach(session1.events, (event) =>
            Effect.gen(function* () {
              collected.push(event);
              if (
                event.type === "runtime_request.updated" &&
                event.runtimeRequest.status === "pending"
              ) {
                yield* session1.respondToRuntimeRequest({
                  requestId: event.runtimeRequest.id,
                  decision: "accept" satisfies ProviderApprovalDecision,
                });
              }
              if (event.type === "turn.terminal") {
                yield* Deferred.succeed(terminalDeferred, event).pipe(Effect.ignore);
              }
            }),
          ).pipe(Effect.forkScoped);

          const appThread = makeAppThread(instanceId, threadId, projectId);
          yield* session1.startTurn({
            appThread,
            threadId,
            runId: RunId.make("run-1"),
            runOrdinal: 1,
            providerTurnOrdinal: 1,
            attemptId: RunAttemptId.make("attempt-1"),
            rootNodeId: NodeId.make("node-root-1"),
            providerThread,
            message: {
              messageId: MessageId.make("msg-u1"),
              text: "Update src/app.ts",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
            modelSelection: {
              instanceId,
              model: "gpt-6.2-sol",
              options: [{ id: "reasoningEffort", value: "high" }],
            },
            runtimePolicy: {
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });

          const terminal1 = yield* Deferred.await(terminalDeferred);
          assert.strictEqual(terminal1.type, "turn.terminal");
          if (terminal1.type === "turn.terminal") {
            assert.strictEqual(terminal1.status, "completed");
          }

          // Exactly one terminal event emitted.
          const terminals = collected.filter((e) => e.type === "turn.terminal");
          assert.strictEqual(terminals.length, 1);

          // Both initial and tool-continuation requests went through withGatedOpenAIGeneration with distinct requestIds and attribution.
          const reserveCalls = accounting.calls.filter((c) => c.kind === "reserve");
          assert.strictEqual(reserveCalls.length, 2);
          assert.strictEqual(reserveCalls[0]?.requestId, "openai:thread-oa-1:attempt-1:step:0");
          assert.strictEqual(reserveCalls[1]?.requestId, "openai:thread-oa-1:attempt-1:step:1");
          assert.strictEqual(reserveCalls[0]?.quote?.attribution?.ecProjectId, projectId);
          assert.strictEqual(reserveCalls[0]?.quote?.attribution?.agentId, "node-root-1");
          assert.strictEqual(reserveCalls[0]?.quote?.attribution?.openaiOrganizationId, "org-test");

          // Verify Responses API enforced params: store:false, stream:true, service_tier:"default", encrypted reasoning include.
          const responseCreates = openaiServer.requests.filter((r) =>
            r.path.endsWith("/responses"),
          );
          assert.strictEqual(responseCreates.length, 2);
          assert.strictEqual(responseCreates[0]?.body.store, false);
          assert.strictEqual(responseCreates[0]?.body.stream, true);
          assert.strictEqual(responseCreates[0]?.body.service_tier, "default");
          assert.deepStrictEqual(responseCreates[0]?.body.include, ["reasoning.encrypted_content"]);
          assert.strictEqual(responseCreates[0]?.headers["openai-organization"], "org-test");
          assert.strictEqual(responseCreates[0]?.headers["openai-project"], "proj-test");

          // Verify distinct latest context usage vs cumulative turnTokenUsage (reasoning included once!).
          const finalTurnEvent = [...collected]
            .reverse()
            .find((e) => e.type === "provider_turn.updated");
          assert.isDefined(finalTurnEvent);
          if (finalTurnEvent?.type === "provider_turn.updated") {
            // Latest step (step 1): 1500 input + 200 output = 1700 (NOT 1750!).
            assert.strictEqual(finalTurnEvent.providerTurn.tokenUsage?.usedTokens, 1_700);
            assert.strictEqual(finalTurnEvent.providerTurn.tokenUsage?.reasoningOutputTokens, 50);
            // Cumulative turn (step 0 + step 1): 2500 input, 500 output (150 reasoning), 700 cached.
            assert.strictEqual(finalTurnEvent.providerTurn.turnTokenUsage?.usageStatus, "complete");
            assert.strictEqual(finalTurnEvent.providerTurn.turnTokenUsage?.inputTokens, 2_500);
            assert.strictEqual(finalTurnEvent.providerTurn.turnTokenUsage?.outputTokens, 500);
            assert.strictEqual(finalTurnEvent.providerTurn.turnTokenUsage?.cachedInputTokens, 700);
            assert.strictEqual(finalTurnEvent.providerTurn.turnTokenUsage?.reasoningTokens, 150);
            assert.isAbove(finalTurnEvent.providerTurn.turnTokenUsage?.cost?.amount ?? 0, 0);
          }

          // MCP ec_ws_replace executed once after approval.
          assert.strictEqual(mcpServer.toolCalls.length, 1);
          assert.strictEqual(mcpServer.toolCalls[0]?.name, "ec_ws_replace");

          // No secret leaked anywhere in emitted events.
          const serializedEvents = JSON.stringify(collected);
          assert.notInclude(serializedEvents, "sk-loopback-verified-key-000001");
          assert.notInclude(serializedEvents, "mcp-secret-token-xyz");

          yield* Fiber.interrupt(eventFiber);

          // Simulate manager restart: open a fresh session, resumeThread, send turn 2, verify stateless replay.
          const session2 = yield* instance.orchestrationAdapter.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("ps-2"),
            modelSelection: { instanceId, model: "gpt-6.2-sol" },
            runtimePolicy: {
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });
          const resumed = yield* session2.resumeThread({ providerThread });
          const terminal2Deferred = yield* Deferred.make<ProviderAdapter.ProviderAdapterV2Event>();
          const fiber2 = yield* Stream.runForEach(session2.events, (event) =>
            event.type === "turn.terminal"
              ? Deferred.succeed(terminal2Deferred, event).pipe(Effect.asVoid)
              : Effect.void,
          ).pipe(Effect.forkScoped);

          yield* session2.startTurn({
            appThread,
            threadId,
            runId: RunId.make("run-2"),
            runOrdinal: 2,
            providerTurnOrdinal: 2,
            attemptId: RunAttemptId.make("attempt-2"),
            rootNodeId: NodeId.make("node-root-2"),
            providerThread: resumed,
            message: {
              messageId: MessageId.make("msg-u2"),
              text: "Follow up after restart",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
            modelSelection: { instanceId, model: "gpt-6.2-sol" },
            runtimePolicy: {
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });
          yield* Deferred.await(terminal2Deferred);
          yield* Fiber.interrupt(fiber2);

          const turn2Create = openaiServer.requests
            .filter((r) => r.path.endsWith("/responses"))
            .at(2);
          const replayedInput = (turn2Create?.body.input ?? []) as ReadonlyArray<
            Record<string, unknown>
          >;
          assert.isTrue(
            replayedInput.some(
              (item) => item.type === "reasoning" && item.encrypted_content === "enc_step_0",
            ),
          );
          assert.isTrue(
            replayedInput.some(
              (item) => item.type === "function_call" && item.call_id === "call_edit_1",
            ),
          );
          assert.isTrue(
            replayedInput.some(
              (item) => item.type === "function_call_output" && item.call_id === "call_edit_1",
            ),
          );
          assert.strictEqual(executedCommands.length, 0);
        }),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
            NodeServices.layer,
            NodeCrypto.layer,
            IdAllocator.layer,
            McpProviderSessions.layer,
            layerInMemoryOpenAIHistoryStore,
          ),
        ),
      ),
  );

  it.live(
    "requires one-shot consent for every unconfined run_command call even if acceptForSession is chosen, and handles interruption cleanly with one terminal event",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const instanceId = ProviderInstanceId.make("openai");
          const threadId = ThreadId.make("thread-oa-cmd");
          const projectId = ProjectId.make("proj-oa-cmd");
          const accounting = makeFakeAccountingService();
          const commandCalls: Array<OpenAICommandRunInput> = [];

          const openaiServer = yield* startLoopbackOpenAIServer((_req, res, callIndex) => {
            res.writeHead(200, { "content-type": "text/event-stream" });
            if (callIndex === 0) {
              res.write(
                sseEvent({
                  type: "response.completed",
                  sequence_number: 1,
                  response: {
                    id: "resp_cmd_0",
                    status: "completed",
                    output: [
                      {
                        id: "fc_cmd_1",
                        type: "function_call",
                        call_id: "call_cmd_1",
                        name: "run_command",
                        arguments: JSON.stringify({ command: "node", args: ["-e", "1"] }),
                      },
                      {
                        id: "fc_cmd_2",
                        type: "function_call",
                        call_id: "call_cmd_2",
                        name: "run_command",
                        arguments: JSON.stringify({ command: "node", args: ["-e", "2"] }),
                      },
                    ],
                    usage: {
                      input_tokens: 100,
                      output_tokens: 40,
                      total_tokens: 140,
                    },
                  },
                }),
              );
              res.end();
              return;
            }
            res.write(
              sseEvent({
                type: "response.completed",
                sequence_number: 1,
                response: {
                  id: "resp_cmd_1",
                  status: "completed",
                  output: [
                    {
                      id: "msg_done",
                      type: "message",
                      role: "assistant",
                      status: "completed",
                      content: [{ type: "output_text", text: "Done", annotations: [] }],
                    },
                  ],
                  usage: { input_tokens: 150, output_tokens: 20, total_tokens: 170 },
                },
              }),
            );
            res.end();
          });

          const mcpServer = yield* startLoopbackMcpServer(() => "ok");
          const host = yield* ProviderHost.ProviderHost;
          const credStore = yield* host.credentials("openai", instanceId);
          yield* credStore.set(
            new TextEncoder().encode(
              JSON.stringify({
                version: 1,
                apiKey: "sk-cmd-consent-key-000001",
                verifiedAt: "2026-12-15T00:00:00.000Z",
              }),
            ),
          );
          const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
          yield* mcpSessions.set({
            environmentId: EnvironmentId.make("env-1"),
            threadId,
            providerSessionId: "mcp-cmd-1",
            providerInstanceId: instanceId,
            endpoint: mcpServer.endpoint,
            authorizationHeader: "Bearer mcp-cmd-token-12345",
            browserToolsAvailable: false,
          });

          const driver = makeOpenAIDriver();
          const instance = yield* driver
            .create({
              instanceId,
              displayName: "OpenAI API",
              enabled: true,
              environment: [],
              config: { enabled: true, organizationId: "", projectId: "" },
            })
            .pipe(
              Effect.provideService(OpenAISdkTestTransport, {
                baseURL: openaiServer.baseURL,
                timeoutMs: 10_000,
              }),
              Effect.provideService(OpenAIAccounting, accounting.service),
              Effect.provideService(OpenAICommandHost, {
                run: (cmdInput) =>
                  Effect.sync(() => {
                    commandCalls.push(cmdInput);
                    return {
                      exitCode: 101,
                      stdout: "s".repeat(33_000),
                      stderr: "error[E0308]: mismatched types",
                      timedOut: false,
                      truncated: false,
                      resolvedCwd: "/workspace",
                    };
                  }),
              }),
            );
          yield* instance.snapshot.refresh;

          const session = yield* instance.orchestrationAdapter.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("ps-cmd"),
            modelSelection: { instanceId, model: "gpt-6.2-sol" },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });
          const providerThread = yield* session.ensureThread({
            threadId,
            modelSelection: { instanceId, model: "gpt-6.2-sol" },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });

          let approvalCount = 0;
          const terminalDeferred = yield* Deferred.make<ProviderAdapter.ProviderAdapterV2Event>();
          const fiber = yield* Stream.runForEach(session.events, (event) =>
            Effect.gen(function* () {
              if (
                event.type === "runtime_request.updated" &&
                event.runtimeRequest.status === "pending"
              ) {
                approvalCount += 1;
                // First command gets acceptForSession; second command MUST STILL ask and is declined!
                yield* session.respondToRuntimeRequest({
                  requestId: event.runtimeRequest.id,
                  decision: approvalCount === 1 ? "acceptForSession" : "decline",
                });
              }
              if (event.type === "turn.terminal") {
                yield* Deferred.succeed(terminalDeferred, event).pipe(Effect.ignore);
              }
            }),
          ).pipe(Effect.forkScoped);

          const appThread = makeAppThread(instanceId, threadId, projectId, {
            runtimeMode: "full-access",
          });
          yield* session.startTurn({
            appThread,
            threadId,
            runId: RunId.make("run-cmd"),
            runOrdinal: 1,
            providerTurnOrdinal: 1,
            attemptId: RunAttemptId.make("attempt-cmd"),
            rootNodeId: NodeId.make("node-cmd"),
            providerThread,
            message: {
              messageId: MessageId.make("msg-cmd"),
              text: "Run commands",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
            modelSelection: { instanceId, model: "gpt-6.2-sol" },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });

          yield* Deferred.await(terminalDeferred);
          yield* Fiber.interrupt(fiber);

          // Both unconfined commands prompted individually; only the accepted one executed.
          assert.strictEqual(approvalCount, 2);
          assert.strictEqual(commandCalls.length, 1);
          assert.isTrue(commandCalls[0]?.explicitOneShotConsent);

          const responseRequests = openaiServer.requests.filter((r) =>
            r.path.endsWith("/responses"),
          );
          assert.strictEqual(responseRequests.length, 2);
          const continuationInput = (responseRequests[1]?.body.input ?? []) as Array<
            Record<string, unknown>
          >;
          const cmd1Output = continuationInput.find(
            (item) => item.type === "function_call_output" && item.call_id === "call_cmd_1",
          );
          assert.isDefined(cmd1Output);
          assert.isString(cmd1Output?.output);
          const cmd1Text = cmd1Output!.output as string;
          assert.isAtMost(cmd1Text.length, 32_000);
          assert.isTrue(
            cmd1Text.startsWith(
              "exitCode=101\n[stderr]\nerror[E0308]: mismatched types\n[stdout]\n",
            ),
          );
          assert.isTrue(cmd1Text.endsWith("\n[output truncated]"));
        }),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
            NodeServices.layer,
            NodeCrypto.layer,
            IdAllocator.layer,
            McpProviderSessions.layer,
            layerInMemoryOpenAIHistoryStore,
          ),
        ),
      ),
  );

  it.live(
    "rejects undiscovered models, unsupported reasoning efforts, and sanitizes upstream errors without leaking secrets",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const instanceId = ProviderInstanceId.make("openai");
          const threadId = ThreadId.make("thread-oa-err");
          const projectId = ProjectId.make("proj-oa-err");
          const accounting = makeFakeAccountingService();

          const openaiServer = yield* startLoopbackOpenAIServer((_req, res) => {
            res.writeHead(401, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                error: {
                  message: "Raw secret leak sk-secret-raw-error-999999",
                  code: "invalid_api_key",
                },
              }),
            );
          });

          const host = yield* ProviderHost.ProviderHost;
          const credStore = yield* host.credentials("openai", instanceId);
          yield* credStore.set(
            new TextEncoder().encode(
              JSON.stringify({
                version: 1,
                apiKey: "sk-secret-raw-error-999999",
                verifiedAt: "2026-12-15T00:00:00.000Z",
              }),
            ),
          );

          const driver = makeOpenAIDriver();
          const instance = yield* driver
            .create({
              instanceId,
              displayName: "OpenAI API",
              enabled: true,
              environment: [],
              config: { enabled: true, organizationId: "", projectId: "" },
            })
            .pipe(
              Effect.provideService(OpenAISdkTestTransport, {
                baseURL: openaiServer.baseURL,
                timeoutMs: 10_000,
              }),
              Effect.provideService(OpenAIAccounting, accounting.service),
            );
          yield* instance.snapshot.refresh;

          const session = yield* instance.orchestrationAdapter.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("ps-err"),
            modelSelection: { instanceId, model: "gpt-6.2-sol" },
            runtimePolicy: {
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });
          const providerThread = yield* session.ensureThread({
            threadId,
            modelSelection: { instanceId, model: "gpt-6.2-sol" },
            runtimePolicy: {
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });

          const appThread = makeAppThread(instanceId, threadId, projectId);
          const terminals: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
          let nextDeferred = yield* Deferred.make<ProviderAdapter.ProviderAdapterV2Event>();
          const fiber = yield* Stream.runForEach(session.events, (event) =>
            event.type === "turn.terminal"
              ? Effect.sync(() => {
                  terminals.push(event);
                }).pipe(Effect.andThen(Deferred.succeed(nextDeferred, event).pipe(Effect.ignore)))
              : Effect.void,
          ).pipe(Effect.forkScoped);

          // 1) Undiscovered model fails closed before hitting OpenAI API.
          yield* session.startTurn({
            appThread,
            threadId,
            runId: RunId.make("run-bad-model"),
            runOrdinal: 1,
            providerTurnOrdinal: 1,
            attemptId: RunAttemptId.make("att-bad-model"),
            rootNodeId: NodeId.make("node-1"),
            providerThread,
            message: {
              messageId: MessageId.make("m1"),
              text: "Hi",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
            modelSelection: { instanceId, model: "gpt-unknown-99" },
            runtimePolicy: {
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });
          const badModelTerminal = yield* Deferred.await(nextDeferred);
          assert.strictEqual(badModelTerminal.type, "turn.terminal");
          if (badModelTerminal.type === "turn.terminal") {
            assert.strictEqual(badModelTerminal.status, "failed");
          }
          assert.strictEqual(openaiServer.requests.length, 0);

          // 2) Unsupported reasoning effort on gpt-6.2-sol ("none" is not supported on gpt-6.2-sol) fails closed.
          nextDeferred = yield* Deferred.make<ProviderAdapter.ProviderAdapterV2Event>();
          yield* session.startTurn({
            appThread,
            threadId,
            runId: RunId.make("run-bad-effort"),
            runOrdinal: 2,
            providerTurnOrdinal: 2,
            attemptId: RunAttemptId.make("att-bad-effort"),
            rootNodeId: NodeId.make("node-2"),
            providerThread,
            message: {
              messageId: MessageId.make("m2"),
              text: "Hi",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
            modelSelection: {
              instanceId,
              model: "gpt-6.2-sol",
              options: [{ id: "reasoningEffort", value: "none" }],
            },
            runtimePolicy: {
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });
          const badEffortTerminal = yield* Deferred.await(nextDeferred);
          if (badEffortTerminal.type === "turn.terminal") {
            assert.strictEqual(badEffortTerminal.status, "failed");
          }
          assert.strictEqual(openaiServer.requests.length, 0);

          // 3) Upstream 401 never leaks raw upstream error text or key.
          nextDeferred = yield* Deferred.make<ProviderAdapter.ProviderAdapterV2Event>();
          yield* session.startTurn({
            appThread,
            threadId,
            runId: RunId.make("run-401"),
            runOrdinal: 3,
            providerTurnOrdinal: 3,
            attemptId: RunAttemptId.make("att-401"),
            rootNodeId: NodeId.make("node-3"),
            providerThread,
            message: {
              messageId: MessageId.make("m3"),
              text: "Hi",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
            modelSelection: { instanceId, model: "gpt-6.2-sol" },
            runtimePolicy: {
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });
          const authErrTerminal = yield* Deferred.await(nextDeferred);
          if (authErrTerminal.type === "turn.terminal" && authErrTerminal.status === "failed") {
            assert.strictEqual(authErrTerminal.failure.class, "permission_error");
            assert.notInclude(authErrTerminal.failure.message, "sk-secret-raw-error-999999");
            assert.notInclude(authErrTerminal.failure.message, "Raw secret leak");
          } else {
            assert.fail("Expected failed terminal for upstream 401");
          }

          yield* Fiber.interrupt(fiber);
          // Also verify history store has zero leaked secrets.
          const historyStore = yield* OpenAIHistoryStore;
          const entries = yield* historyStore.load({
            providerThreadId: providerThread.id,
            providerInstanceId: instanceId,
            projectId,
            threadId,
            targetKey: "org=|project=",
          });
          assert.notInclude(JSON.stringify(entries), "sk-secret-raw-error-999999");
        }),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
            NodeServices.layer,
            NodeCrypto.layer,
            IdAllocator.layer,
            McpProviderSessions.layer,
            layerInMemoryOpenAIHistoryStore,
          ),
        ),
      ),
  );

  it.live(
    "cancels an in-flight stream on interruptTurn with a single interrupted terminal event and conservative accounting hold",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const instanceId = ProviderInstanceId.make("openai");
          const threadId = ThreadId.make("thread-oa-cancel");
          const projectId = ProjectId.make("proj-oa-cancel");
          const accounting = makeFakeAccountingService();
          const streamOpened = yield* Deferred.make<void>();
          let openResponse: NodeHttp.ServerResponse | undefined;

          const openaiServer = yield* startLoopbackOpenAIServer((_req, res) => {
            openResponse = res;
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.write(
              sseEvent({
                type: "response.created",
                sequence_number: 1,
                response: { id: "resp_cancel_1", status: "in_progress", output: [] },
              }),
            );
            res.write(
              sseEvent({
                type: "response.output_text.delta",
                sequence_number: 2,
                item_id: "msg_c1",
                output_index: 0,
                content_index: 0,
                delta: "Working on it...\n",
              }),
            );
            Deferred.doneUnsafe(streamOpened, Exit.void);
          });

          const host = yield* ProviderHost.ProviderHost;
          const credStore = yield* host.credentials("openai", instanceId);
          yield* credStore.set(
            new TextEncoder().encode(
              JSON.stringify({
                version: 1,
                apiKey: "sk-cancel-test-key-000001",
                verifiedAt: "2026-12-15T00:00:00.000Z",
              }),
            ),
          );

          const driver = makeOpenAIDriver();
          const instance = yield* driver
            .create({
              instanceId,
              displayName: "OpenAI API",
              enabled: true,
              environment: [],
              config: { enabled: true, organizationId: "", projectId: "" },
            })
            .pipe(
              Effect.provideService(OpenAISdkTestTransport, {
                baseURL: openaiServer.baseURL,
                timeoutMs: 10_000,
              }),
              Effect.provideService(OpenAIAccounting, accounting.service),
            );
          yield* instance.snapshot.refresh;

          const session = yield* instance.orchestrationAdapter.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("ps-cancel"),
            modelSelection: { instanceId, model: "gpt-6.2-sol" },
            runtimePolicy: {
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });
          const providerThread = yield* session.ensureThread({
            threadId,
            modelSelection: { instanceId, model: "gpt-6.2-sol" },
            runtimePolicy: {
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });

          let startedTurnId:
            | ProviderAdapter.ProviderAdapterV2InterruptInput["providerTurnId"]
            | undefined;
          const terminals: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
          const firstDeltaSeen = yield* Deferred.make<void>();
          const terminalDeferred = yield* Deferred.make<ProviderAdapter.ProviderAdapterV2Event>();
          const fiber = yield* Stream.runForEach(session.events, (event) =>
            Effect.gen(function* () {
              if (event.type === "provider_turn.updated" && startedTurnId === undefined) {
                startedTurnId = event.providerTurn.id;
              }
              if (event.type === "message.updated") {
                yield* Deferred.succeed(firstDeltaSeen, undefined).pipe(Effect.ignore);
              }
              if (event.type === "turn.terminal") {
                terminals.push(event);
                yield* Deferred.succeed(terminalDeferred, event).pipe(Effect.ignore);
              }
            }),
          ).pipe(Effect.forkScoped);

          yield* session.startTurn({
            appThread: makeAppThread(instanceId, threadId, projectId),
            threadId,
            runId: RunId.make("run-cancel"),
            runOrdinal: 1,
            providerTurnOrdinal: 1,
            attemptId: RunAttemptId.make("att-cancel"),
            rootNodeId: NodeId.make("node-cancel"),
            providerThread,
            message: {
              messageId: MessageId.make("msg-cancel"),
              text: "Stream forever",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
            modelSelection: { instanceId, model: "gpt-6.2-sol" },
            runtimePolicy: {
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });

          yield* Deferred.await(streamOpened);
          yield* Deferred.await(firstDeltaSeen);
          assert.isDefined(startedTurnId);
          yield* session.interruptTurn({
            providerThread,
            providerTurnId: startedTurnId!,
          });
          const terminal = yield* Deferred.await(terminalDeferred);
          openResponse?.end();
          yield* Fiber.interrupt(fiber);

          assert.strictEqual(terminals.length, 1);
          if (terminal.type === "turn.terminal") {
            assert.strictEqual(terminal.status, "interrupted");
          }
          const settle = accounting.settlements.get("openai:thread-oa-cancel:att-cancel:step:0");
          assert.strictEqual(settle?.kind, "unresolved_hold");
        }),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
            NodeServices.layer,
            NodeCrypto.layer,
            IdAllocator.layer,
            McpProviderSessions.layer,
            layerInMemoryOpenAIHistoryStore,
          ),
        ),
      ),
  );

  it.live(
    "resolves real project identity on cold injectHistory, rollbackThread, and forkThread without projectId=threadId fallback while preserving multiline boundaries and project isolation",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const instanceId = ProviderInstanceId.make("openai");
          const realProjectId = ProjectId.make("proj-real-1");
          const unrelatedProjectId = ProjectId.make("proj-unrelated-2");
          const threadId = ThreadId.make("thread-cold-1");
          const forkedThreadId = ThreadId.make("thread-cold-fork");
          const accounting = makeFakeAccountingService();
          const historyStore = yield* OpenAIHistoryStore;

          const openaiServer = yield* startLoopbackOpenAIServer((_req, res, callIndex) => {
            res.writeHead(200, { "content-type": "text/event-stream" });
            const reply = `Reply ${callIndex}`;
            res.write(
              sseEvent({
                type: "response.completed",
                sequence_number: 1,
                response: {
                  id: `resp_cold_${callIndex}`,
                  status: "completed",
                  output: [
                    {
                      id: `msg_cold_${callIndex}`,
                      type: "message",
                      role: "assistant",
                      status: "completed",
                      phase: "final_answer",
                      content: [{ type: "output_text", text: reply, annotations: [] }],
                    },
                  ],
                  usage: {
                    input_tokens: 100,
                    output_tokens: 10,
                    total_tokens: 110,
                    input_tokens_details: { cached_tokens: 0 },
                    output_tokens_details: { reasoning_tokens: 0 },
                  },
                },
              }),
            );
            res.end();
          });

          const identities = new Map<ThreadId, ProjectId>([
            [threadId, realProjectId],
            [forkedThreadId, realProjectId],
          ]);
          const fakeProviderHost: OpenAIProviderHostService = {
            resolveThreadIdentity: (tid) => {
              const pid = identities.get(tid);
              return pid
                ? Effect.succeed({ threadId: tid, projectId: pid })
                : Effect.fail(
                    new OpenAIProviderHostError({
                      code: "thread_not_found",
                      detail: "Missing thread",
                    }),
                  );
            },
            resolveThreadAuthority: (tid) => {
              const pid = identities.get(tid);
              return pid
                ? Effect.succeed({
                    threadId: tid,
                    projectId: pid,
                    deleted: false,
                    runtimeMode: "approval-required",
                    interactionMode: "default",
                    worktreePath: null,
                    isSubagent: false,
                    isLinkedEnvironment: false,
                    isIsolatedWorkspace: false,
                    workspaceRoot: "/workspace",
                    delegatedRoles: [],
                    isIndependentReviewer: false,
                  })
                : Effect.fail(
                    new OpenAIProviderHostError({
                      code: "thread_not_found",
                      detail: "Missing thread",
                    }),
                  );
            },
          };

          const driver = makeOpenAIDriver();
          const createInstance = (withHost: boolean) =>
            driver
              .create({
                instanceId,
                displayName: "OpenAI API",
                enabled: true,
                environment: [],
                config: driver.defaultConfig(),
              })
              .pipe(
                Effect.provideService(OpenAIAccounting, accounting.service),
                Effect.provideService(OpenAISdkTestTransport, { baseURL: openaiServer.baseURL }),
                withHost
                  ? Effect.provideService(OpenAIProviderHost, fakeProviderHost)
                  : (eff) => eff,
              );

          yield* seedLoopbackApiKey(instanceId, "sk-test-cold-1234567890");
          const instance = yield* createInstance(true);
          const snap = yield* instance.snapshot.refresh;
          assert.strictEqual(snap.status, "ready");
          const adapter = instance.orchestrationAdapter!;

          // 1) Cold injectHistory BEFORE any startTurn, with multiline context & multiline turns.
          const session1 = yield* adapter.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("ps-cold-1"),
            modelSelection: { instanceId, model: "gpt-6.2-sol" },
            runtimePolicy: {
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });
          const providerThread = yield* session1.ensureThread({
            threadId,
            modelSelection: { instanceId, model: "gpt-6.2-sol" },
            runtimePolicy: {
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });

          const injected = yield* session1.injectHistory!({
            providerThread,
            context: "Handoff header line 1\nHandoff header line 2",
            messages: [
              {
                role: "user",
                text: "Prior user line 1\nPrior user line 2",
                threadId,
                runId: null,
                itemId: "item-u1" as never,
                providerThreadId: null,
                status: "completed",
                kind: "user_message",
              },
              {
                role: "assistant",
                text: "Prior assistant line 1\nPrior assistant line 2",
                threadId,
                runId: null,
                itemId: "item-a1" as never,
                providerThreadId: null,
                status: "completed",
                kind: "assistant_message",
              },
            ],
          });
          assert.isTrue(injected);

          // Second injectHistory preserves positional order without colliding at itemIndex 0.
          yield* session1.injectHistory!({
            providerThread,
            context: "",
            messages: [
              {
                role: "user",
                text: "Delta line 1\nDelta line 2",
                threadId,
                runId: null,
                itemId: "item-u2" as never,
                providerThreadId: null,
                status: "completed",
                kind: "user_message",
              },
            ],
          });

          // Seed unrelated project under the exact same providerThreadId/threadId to prove isolation.
          yield* historyStore.append({
            scope: {
              providerThreadId: providerThread.id,
              providerInstanceId: instanceId,
              projectId: unrelatedProjectId,
              threadId,
              targetKey: "org=|project=",
            },
            entries: [
              {
                providerTurnId: ProviderTurnId.make("turn-unrel"),
                runOrdinal: 2,
                itemIndex: 0,
                itemKind: "user_message",
                callId: null,
                status: "committed",
                payload: {
                  type: "message",
                  role: "user",
                  content: [{ type: "input_text", text: "Unrelated project prompt" }],
                },
                createdAtMs: 1,
              },
            ],
          });

          const runAndAwait = (
            session: ProviderAdapter.ProviderAdapterV2SessionRuntime,
            pThread: ProviderAdapter.ProviderAdapterV2TurnInput["providerThread"],
            opts: {
              readonly tid: ThreadId;
              readonly runOrdinal: number;
              readonly attemptId: string;
              readonly text: string;
            },
          ) =>
            Effect.gen(function* () {
              const done = yield* Deferred.make<ProviderAdapter.ProviderAdapterV2Event>();
              const f = yield* Stream.runForEach(session.events, (event) =>
                event.type === "turn.terminal"
                  ? Deferred.succeed(done, event).pipe(Effect.asVoid)
                  : Effect.void,
              ).pipe(Effect.forkScoped);
              yield* session.startTurn({
                appThread: makeAppThread(instanceId, opts.tid, realProjectId),
                threadId: opts.tid,
                runId: RunId.make(`run-${opts.attemptId}`),
                runOrdinal: opts.runOrdinal,
                providerTurnOrdinal: opts.runOrdinal,
                attemptId: RunAttemptId.make(opts.attemptId),
                rootNodeId: NodeId.make(`node-${opts.attemptId}`),
                providerThread: pThread,
                message: {
                  messageId: MessageId.make(`msg-${opts.attemptId}`),
                  text: opts.text,
                  attachments: [],
                  createdBy: "user",
                  creationSource: "web",
                },
                modelSelection: { instanceId, model: "gpt-6.2-sol" },
                runtimePolicy: {
                  runtimeMode: "approval-required",
                  interactionMode: "default",
                  cwd: "/workspace",
                },
              });
              const terminal = yield* Deferred.await(done);
              yield* Fiber.interrupt(f);
              return terminal;
            });

          // First turn immediately sees injected history with multiline boundaries intact.
          const t1 = yield* runAndAwait(session1, providerThread, {
            tid: threadId,
            runOrdinal: 1,
            attemptId: "att-cold-1",
            text: "New turn 1",
          });
          assert.strictEqual(t1.type, "turn.terminal");
          if (t1.type === "turn.terminal") assert.strictEqual(t1.status, "completed");

          const req0Input = openaiServer.requests.filter((r) => r.path.endsWith("/responses"))[0]!
            .body.input as ReadonlyArray<{
            role?: string;
            content?: ReadonlyArray<{ text?: string }>;
          }>;
          assert.strictEqual(req0Input.length, 5);
          assert.strictEqual(
            req0Input[0]?.content?.[0]?.text,
            "Handoff header line 1\nHandoff header line 2",
          );
          assert.strictEqual(
            req0Input[1]?.content?.[0]?.text,
            "Prior user line 1\nPrior user line 2",
          );
          assert.strictEqual(
            req0Input[2]?.content?.[0]?.text,
            "Prior assistant line 1\nPrior assistant line 2",
          );
          assert.strictEqual(req0Input[3]?.content?.[0]?.text, "Delta line 1\nDelta line 2");
          assert.strictEqual(req0Input[4]?.content?.[0]?.text, "New turn 1");

          // Turn 2 adds ordinal 2 so we can test rollback and fork in fresh sessions.
          yield* runAndAwait(session1, providerThread, {
            tid: threadId,
            runOrdinal: 2,
            attemptId: "att-cold-2",
            text: "New turn 2 to discard",
          });

          // 2) Cold forkThread in a FRESH session (before any startTurn in session2).
          const session2 = yield* adapter.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("ps-cold-2"),
            modelSelection: { instanceId, model: "gpt-6.2-sol" },
            runtimePolicy: {
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });
          const forkedProviderThread = yield* session2.forkThread({
            sourceProviderThread: providerThread,
            targetThreadId: forkedThreadId,
          });
          const forkedSession = yield* adapter.openSession({
            threadId: forkedThreadId,
            providerSessionId: ProviderSessionId.make("ps-cold-fork"),
            modelSelection: { instanceId, model: "gpt-6.2-sol" },
            runtimePolicy: {
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });
          yield* runAndAwait(forkedSession, forkedProviderThread, {
            tid: forkedThreadId,
            runOrdinal: 3,
            attemptId: "att-cold-fork",
            text: "Fork continuation",
          });
          const forkReqInput = openaiServer.requests
            .filter((r) => r.path.endsWith("/responses"))
            .at(-1)!.body.input as ReadonlyArray<{
            content?: ReadonlyArray<{ text?: string }>;
          }>;
          assert.isTrue(
            forkReqInput.some((item) => item.content?.[0]?.text === "New turn 2 to discard"),
          );

          // 3) Cold rollbackThread in a FRESH session (before any startTurn in session3).
          const session3 = yield* adapter.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("ps-cold-3"),
            modelSelection: { instanceId, model: "gpt-6.2-sol" },
            runtimePolicy: {
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });
          const turn1ProviderTurnId =
            t1.type === "turn.terminal" && t1.providerTurnId !== null
              ? t1.providerTurnId
              : ProviderTurnId.make("pt-1");
          yield* session3.rollbackThread({
            providerThread,
            providerThreadTurns: [],
            target: {
              type: "provider_turn",
              checkpointId: CheckpointId.make("cp-1"),
              appRunOrdinal: 1,
              providerTurn: {
                id: turn1ProviderTurnId,
                providerThreadId: providerThread.id,
                nodeId: NodeId.make("node-att-cold-1"),
                runAttemptId: RunAttemptId.make("att-cold-1"),
                nativeTurnRef: null,
                ordinal: 1 as never,
                status: "completed",
                startedAt: DateTime.makeUnsafe("2026-12-15T00:00:00.000Z"),
                completedAt: DateTime.makeUnsafe("2026-12-15T00:00:01.000Z"),
              },
            },
          });

          yield* runAndAwait(session3, providerThread, {
            tid: threadId,
            runOrdinal: 2,
            attemptId: "att-cold-after-rollback",
            text: "Replacement turn 2",
          });
          const afterRollbackInput = openaiServer.requests
            .filter((r) => r.path.endsWith("/responses"))
            .at(-1)!.body.input as ReadonlyArray<{
            content?: ReadonlyArray<{ text?: string }>;
          }>;
          assert.isFalse(
            afterRollbackInput.some((item) => item.content?.[0]?.text === "New turn 2 to discard"),
          );
          assert.isTrue(
            afterRollbackInput.some((item) => item.content?.[0]?.text === "New turn 1"),
          );
          assert.isTrue(
            afterRollbackInput.some((item) => item.content?.[0]?.text === "Replacement turn 2"),
          );

          // Unrelated project history remains untouched.
          const unrelatedEntries = yield* historyStore.load({
            providerThreadId: providerThread.id,
            providerInstanceId: instanceId,
            projectId: unrelatedProjectId,
            threadId,
            targetKey: "org=|project=",
          });
          assert.strictEqual(unrelatedEntries.length, 1);

          // 4) Without OpenAIProviderHost, cold inject/rollback/fork fails closed (no projectId=threadId fallback).
          const noHostInstance = yield* createInstance(false);
          const noHostSession = yield* noHostInstance.orchestrationAdapter!.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("ps-no-host"),
            modelSelection: { instanceId, model: "gpt-6.2-sol" },
            runtimePolicy: {
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });
          const injectFail = yield* Effect.exit(
            noHostSession.injectHistory!({
              providerThread,
              context: "Must fail",
              messages: [],
            }),
          );
          assert.isTrue(Exit.isFailure(injectFail));
        }),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
            NodeServices.layer,
            NodeCrypto.layer,
            IdAllocator.layer,
            McpProviderSessions.layer,
            layerInMemoryOpenAIHistoryStore,
          ),
        ),
      ),
  );

  it.live(
    "transmits explicit reasoning effort 'none' without summary across first and continuation requests, suppresses raw reasoning text, and classifies spend/credit stream failures safely",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const instanceId = ProviderInstanceId.make("openai");
          const threadId = ThreadId.make("thread-oa-none");
          const projectId = ProjectId.make("proj-oa-none");
          const accounting = makeFakeAccountingService();
          const mcpServer = yield* startLoopbackMcpServer(() => "read-ok");
          const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
          yield* mcpSessions.set({
            environmentId: EnvironmentId.make("env-none"),
            threadId,
            providerSessionId: "ps-none",
            providerInstanceId: instanceId,
            endpoint: mcpServer.endpoint,
            authorizationHeader: "Bearer mcp-none-token",
            browserToolsAvailable: false,
            capabilities: new Set(["workspace"]),
          });

          const openaiServer = yield* startLoopbackOpenAIServer((_req, res, callIndex) => {
            res.writeHead(200, { "content-type": "text/event-stream" });
            if (callIndex === 0) {
              res.write(
                sseEvent({
                  type: "response.reasoning_text.delta",
                  sequence_number: 1,
                  delta: "RAW_INTERNAL_CHAIN_OF_THOUGHT_SECRET",
                }),
              );
              res.write(
                sseEvent({
                  type: "response.completed",
                  sequence_number: 2,
                  response: {
                    id: "resp_none_0",
                    status: "completed",
                    output: [
                      {
                        id: "fc_none_1",
                        type: "function_call",
                        call_id: "call_none_1",
                        name: "ec_ws_read",
                        arguments: JSON.stringify({ path: "README.md" }),
                      },
                    ],
                    usage: {
                      input_tokens: 90,
                      output_tokens: 20,
                      total_tokens: 110,
                      input_tokens_details: { cached_tokens: 0 },
                      output_tokens_details: { reasoning_tokens: 0 },
                    },
                  },
                }),
              );
              res.end();
              return;
            }
            if (callIndex === 1) {
              res.write(
                sseEvent({
                  type: "response.completed",
                  sequence_number: 1,
                  response: {
                    id: "resp_none_1",
                    status: "completed",
                    output: [
                      {
                        id: "msg_none_1",
                        type: "message",
                        role: "assistant",
                        status: "completed",
                        phase: "final_answer",
                        content: [
                          { type: "output_text", text: "Done with none.", annotations: [] },
                        ],
                      },
                    ],
                    usage: {
                      input_tokens: 140,
                      output_tokens: 15,
                      total_tokens: 155,
                      input_tokens_details: { cached_tokens: 0 },
                      output_tokens_details: { reasoning_tokens: 0 },
                    },
                  },
                }),
              );
              res.end();
              return;
            }
            if (callIndex === 2) {
              res.write(
                sseEvent({
                  type: "response.failed",
                  sequence_number: 1,
                  response: {
                    id: "resp_fail_spend",
                    status: "failed",
                    output: [],
                    error: {
                      code: "project_spend_limit_exceeded",
                      message: "Raw upstream billing leak sk-secret1234567890",
                    },
                  },
                }),
              );
              res.end();
              return;
            }
            res.write(
              sseEvent({
                type: "error",
                sequence_number: 1,
                code: "credit_balance_exhausted",
                message: "Raw upstream credit leak",
                param: null,
              }),
            );
            res.end();
          });

          yield* seedLoopbackApiKey(instanceId, "sk-test-none-1234567890");
          const driver = makeOpenAIDriver();
          const instance = yield* driver
            .create({
              instanceId,
              displayName: "OpenAI API",
              enabled: true,
              environment: [],
              config: driver.defaultConfig(),
            })
            .pipe(
              Effect.provideService(OpenAIAccounting, accounting.service),
              Effect.provideService(OpenAISdkTestTransport, { baseURL: openaiServer.baseURL }),
            );
          const snapNone = yield* instance.snapshot.refresh;
          assert.strictEqual(snapNone.status, "ready");
          const session = yield* instance.orchestrationAdapter!.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("ps-none"),
            modelSelection: {
              instanceId,
              model: "gpt-6-luna",
              options: [{ id: "reasoningEffort", value: "none" }],
            },
            runtimePolicy: {
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });
          const providerThread = yield* session.ensureThread({
            threadId,
            modelSelection: {
              instanceId,
              model: "gpt-6-luna",
              options: [{ id: "reasoningEffort", value: "none" }],
            },
            runtimePolicy: {
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });

          const runTurn = (attemptId: string, runOrdinal: number, text: string) =>
            Effect.gen(function* () {
              const collected: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
              const done = yield* Deferred.make<ProviderAdapter.ProviderAdapterV2Event>();
              const f = yield* Stream.runForEach(session.events, (event) =>
                Effect.gen(function* () {
                  collected.push(event);
                  if (event.type === "turn.terminal") {
                    yield* Deferred.succeed(done, event).pipe(Effect.ignore);
                  }
                }),
              ).pipe(Effect.forkScoped);
              yield* session.startTurn({
                appThread: makeAppThread(instanceId, threadId, projectId),
                threadId,
                runId: RunId.make(`run-${attemptId}`),
                runOrdinal,
                providerTurnOrdinal: runOrdinal,
                attemptId: RunAttemptId.make(attemptId),
                rootNodeId: NodeId.make(`node-${attemptId}`),
                providerThread,
                message: {
                  messageId: MessageId.make(`msg-${attemptId}`),
                  text,
                  attachments: [],
                  createdBy: "user",
                  creationSource: "web",
                },
                modelSelection: {
                  instanceId,
                  model: "gpt-6-luna",
                  options: [{ id: "reasoningEffort", value: "none" }],
                },
                runtimePolicy: {
                  runtimeMode: "approval-required",
                  interactionMode: "default",
                  cwd: "/workspace",
                },
              });
              const terminal = yield* Deferred.await(done);
              yield* Fiber.interrupt(f);
              return { terminal, collected };
            });

          const first = yield* runTurn("att-none-1", 1, "Read README");
          assert.strictEqual(first.terminal.type, "turn.terminal");
          if (first.terminal.type === "turn.terminal") {
            assert.strictEqual(first.terminal.status, "completed");
          }

          // Both initial and continuation requests explicitly send reasoning: { effort: "none" } without summary/include.
          const createReqs = openaiServer.requests.filter((r) => r.path.endsWith("/responses"));
          assert.strictEqual(createReqs.length, 2);
          for (const req of createReqs) {
            assert.deepStrictEqual(req.body.reasoning, { effort: "none" });
            assert.isUndefined(req.body.include);
          }

          // Raw reasoning_text.delta must NEVER appear in emitted turn items.
          assert.isFalse(
            first.collected.some(
              (event) =>
                event.type === "turn_item.updated" &&
                event.turnItem.type === "reasoning" &&
                event.turnItem.text.includes("RAW_INTERNAL_CHAIN_OF_THOUGHT_SECRET"),
            ),
          );

          // SSE response.failed with spend limit classifies as usage_limit, non-retryable, no upstream leak.
          const spendFail = yield* runTurn("att-none-spend", 2, "Hit spend limit");
          if (spendFail.terminal.type === "turn.terminal") {
            assert.strictEqual(spendFail.terminal.status, "failed");
            assert.strictEqual(spendFail.terminal.failure?.class, "usage_limit");
            assert.strictEqual(spendFail.terminal.failure?.code, "project_spend_limit_exceeded");
            assert.isFalse(spendFail.terminal.failure?.retryable);
            assert.isFalse(spendFail.terminal.failure?.message.includes("Raw upstream"));
            assert.isFalse(spendFail.terminal.failure?.message.includes("sk-secret"));
          }

          // SSE error with credit_balance_exhausted classifies as usage_limit, non-retryable, no upstream leak.
          const creditFail = yield* runTurn("att-none-credit", 3, "Hit credit limit");
          if (creditFail.terminal.type === "turn.terminal") {
            assert.strictEqual(creditFail.terminal.status, "failed");
            assert.strictEqual(creditFail.terminal.failure?.class, "usage_limit");
            assert.strictEqual(creditFail.terminal.failure?.code, "credit_balance_exhausted");
            assert.isFalse(creditFail.terminal.failure?.retryable);
            assert.isFalse(creditFail.terminal.failure?.message.includes("Raw upstream"));
          }
        }),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
            NodeServices.layer,
            NodeCrypto.layer,
            IdAllocator.layer,
            McpProviderSessions.layer,
            layerInMemoryOpenAIHistoryStore,
          ),
        ),
      ),
  );

  it.live(
    "preserves ordered commentary phase/id/annotations and settled side effects across multi-call interruption without orphan reasoning on next fresh turn",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const instanceId = ProviderInstanceId.make("openai");
          const threadId = ThreadId.make("thread-oa-order");
          const projectId = ProjectId.make("proj-oa-order");
          const accounting = makeFakeAccountingService();
          const mcpServer = yield* startLoopbackMcpServer((name) => `result-for-${name}`);
          const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
          yield* mcpSessions.set({
            environmentId: EnvironmentId.make("env-order"),
            threadId,
            providerSessionId: "ps-order-1",
            providerInstanceId: instanceId,
            endpoint: mcpServer.endpoint,
            authorizationHeader: "Bearer mcp-order-token",
            browserToolsAvailable: false,
            capabilities: new Set(["workspace"]),
          });

          const openaiServer = yield* startLoopbackOpenAIServer((_req, res, callIndex) => {
            res.writeHead(200, { "content-type": "text/event-stream" });
            if (callIndex === 0) {
              res.write(
                sseEvent({
                  type: "response.completed",
                  sequence_number: 1,
                  response: {
                    id: "resp_order_0",
                    status: "completed",
                    output: [
                      {
                        id: "msg_commentary_1",
                        type: "message",
                        role: "assistant",
                        status: "completed",
                        phase: "commentary",
                        content: [
                          {
                            type: "output_text",
                            text: "Reading file before editing.",
                            annotations: [
                              {
                                type: "url_citation",
                                start_index: 0,
                                end_index: 7,
                                title: "Guide",
                                url: "https://developers.openai.com/api/docs/guides/conversation-state",
                              },
                            ],
                          },
                        ],
                      },
                      {
                        id: "rs_order_1",
                        type: "reasoning",
                        summary: [{ type: "summary_text", text: "Step 1" }],
                        encrypted_content: "enc_order_1",
                      },
                      {
                        id: "fc_order_1",
                        type: "function_call",
                        call_id: "call_order_1",
                        name: "ec_ws_read",
                        arguments: JSON.stringify({ path: "README.md" }),
                      },
                      {
                        id: "rs_order_2",
                        type: "reasoning",
                        summary: [{ type: "summary_text", text: "Step 2" }],
                        encrypted_content: "enc_order_2",
                      },
                      {
                        id: "fc_order_2",
                        type: "function_call",
                        call_id: "call_order_2",
                        name: "ec_ws_replace",
                        arguments: JSON.stringify({ path: "README.md", old: "a", new: "b" }),
                      },
                    ],
                    usage: {
                      input_tokens: 100,
                      output_tokens: 40,
                      total_tokens: 140,
                      input_tokens_details: { cached_tokens: 0 },
                      output_tokens_details: { reasoning_tokens: 10 },
                    },
                  },
                }),
              );
              res.end();
              return;
            }
            res.write(
              sseEvent({
                type: "response.completed",
                sequence_number: 1,
                response: {
                  id: "resp_order_1",
                  status: "completed",
                  output: [
                    {
                      id: "msg_final_2",
                      type: "message",
                      role: "assistant",
                      status: "completed",
                      phase: "final_answer",
                      content: [
                        { type: "output_text", text: "Recovered cleanly.", annotations: [] },
                      ],
                    },
                  ],
                  usage: {
                    input_tokens: 180,
                    output_tokens: 20,
                    total_tokens: 200,
                    input_tokens_details: { cached_tokens: 0 },
                    output_tokens_details: { reasoning_tokens: 0 },
                  },
                },
              }),
            );
            res.end();
          });

          yield* seedLoopbackApiKey(instanceId, "sk-test-order-1234567890");
          const driver = makeOpenAIDriver();
          const instance = yield* driver
            .create({
              instanceId,
              displayName: "OpenAI API",
              enabled: true,
              environment: [],
              config: driver.defaultConfig(),
            })
            .pipe(
              Effect.provideService(OpenAIAccounting, accounting.service),
              Effect.provideService(OpenAISdkTestTransport, { baseURL: openaiServer.baseURL }),
            );
          const snapOrder = yield* instance.snapshot.refresh;
          assert.strictEqual(snapOrder.status, "ready");
          const adapter = instance.orchestrationAdapter!;

          const session1 = yield* adapter.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("ps-order-1"),
            modelSelection: { instanceId, model: "gpt-6.2-sol" },
            runtimePolicy: {
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });
          const providerThread = yield* session1.ensureThread({
            threadId,
            modelSelection: { instanceId, model: "gpt-6.2-sol" },
            runtimePolicy: {
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });

          let activeTurnId: ProviderTurnId | undefined;
          const approvalRequested = yield* Deferred.make<void>();
          const turn1Done = yield* Deferred.make<ProviderAdapter.ProviderAdapterV2Event>();
          const f1 = yield* Stream.runForEach(session1.events, (event) =>
            Effect.gen(function* () {
              if (event.type === "provider_turn.updated" && activeTurnId === undefined) {
                activeTurnId = event.providerTurn.id;
              }
              if (
                event.type === "runtime_request.updated" &&
                event.runtimeRequest.status === "pending"
              ) {
                yield* Deferred.succeed(approvalRequested, undefined).pipe(Effect.ignore);
              }
              if (event.type === "turn.terminal") {
                yield* Deferred.succeed(turn1Done, event).pipe(Effect.ignore);
              }
            }),
          ).pipe(Effect.forkScoped);

          yield* session1.startTurn({
            appThread: makeAppThread(instanceId, threadId, projectId),
            threadId,
            runId: RunId.make("run-order-1"),
            runOrdinal: 1,
            providerTurnOrdinal: 1,
            attemptId: RunAttemptId.make("att-order-1"),
            rootNodeId: NodeId.make("node-order-1"),
            providerThread,
            message: {
              messageId: MessageId.make("msg-order-1"),
              text: "Read and edit",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
            modelSelection: { instanceId, model: "gpt-6.2-sol" },
            runtimePolicy: {
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });

          // Wait until call_1 settled and call_2 is awaiting approval, then interrupt!
          yield* Deferred.await(approvalRequested);
          yield* session1.interruptTurn({
            providerThread,
            providerTurnId: activeTurnId!,
          });
          const term1 = yield* Deferred.await(turn1Done);
          yield* Fiber.interrupt(f1);
          assert.strictEqual(term1.type, "turn.terminal");
          if (term1.type === "turn.terminal") assert.strictEqual(term1.status, "interrupted");
          // Only call_1 executed before interrupt; call_2 never ran.
          assert.strictEqual(mcpServer.toolCalls.length, 1);
          assert.strictEqual(mcpServer.toolCalls[0]?.name, "ec_ws_read");

          // Fresh session Turn 2: verify exact SDK replay input.
          const session2 = yield* adapter.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("ps-order-2"),
            modelSelection: { instanceId, model: "gpt-6.2-sol" },
            runtimePolicy: {
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });
          yield* mcpSessions.set({
            environmentId: EnvironmentId.make("env-order"),
            threadId,
            providerSessionId: "ps-order-2",
            providerInstanceId: instanceId,
            endpoint: mcpServer.endpoint,
            authorizationHeader: "Bearer mcp-order-token-2",
            browserToolsAvailable: false,
            capabilities: new Set(["workspace"]),
          });
          const turn2Done = yield* Deferred.make<ProviderAdapter.ProviderAdapterV2Event>();
          const f2 = yield* Stream.runForEach(session2.events, (event) =>
            event.type === "turn.terminal"
              ? Deferred.succeed(turn2Done, event).pipe(Effect.asVoid)
              : Effect.void,
          ).pipe(Effect.forkScoped);

          yield* session2.startTurn({
            appThread: makeAppThread(instanceId, threadId, projectId),
            threadId,
            runId: RunId.make("run-order-2"),
            runOrdinal: 2,
            providerTurnOrdinal: 2,
            attemptId: RunAttemptId.make("att-order-2"),
            rootNodeId: NodeId.make("node-order-2"),
            providerThread,
            message: {
              messageId: MessageId.make("msg-order-2"),
              text: "Continue cleanly",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
            modelSelection: { instanceId, model: "gpt-6.2-sol" },
            runtimePolicy: {
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });
          const term2 = yield* Deferred.await(turn2Done);
          yield* Fiber.interrupt(f2);
          assert.strictEqual(term2.type, "turn.terminal");
          if (term2.type === "turn.terminal") assert.strictEqual(term2.status, "completed");

          // call_1 was NEVER re-executed on replay.
          assert.strictEqual(mcpServer.toolCalls.length, 1);

          const turn2Input = openaiServer.requests.filter((r) => r.path.endsWith("/responses"))[1]!
            .body.input as ReadonlyArray<Record<string, unknown>>;
          assert.deepStrictEqual(
            turn2Input.map((item) => item.type),
            ["message", "message", "reasoning", "function_call", "function_call_output", "message"],
          );
          assert.strictEqual(turn2Input[1]?.id, "msg_commentary_1");
          assert.strictEqual(turn2Input[1]?.phase, "commentary");
          assert.strictEqual(turn2Input[2]?.id, "rs_order_1");
          assert.strictEqual(turn2Input[2]?.encrypted_content, "enc_order_1");
          assert.strictEqual(turn2Input[3]?.call_id, "call_order_1");
          assert.strictEqual(turn2Input[4]?.call_id, "call_order_1");
          // Orphan rs_order_2 and unsettled call_order_2 were NOT replayed!
          assert.isFalse(turn2Input.some((item) => item.id === "rs_order_2"));
          assert.isFalse(turn2Input.some((item) => item.call_id === "call_order_2"));
        }),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
            NodeServices.layer,
            NodeCrypto.layer,
            IdAllocator.layer,
            McpProviderSessions.layer,
            layerInMemoryOpenAIHistoryStore,
          ),
        ),
      ),
  );

  it.live(
    "enforces live ancestor lineage, exact approval prompts/validation, tightened policy after approval, and full MCP credential rotation",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const instanceId = ProviderInstanceId.make("openai");
          const threadId = ThreadId.make("thread-oa-authz");
          const projectId = ProjectId.make("proj-oa-authz");
          const accounting = makeFakeAccountingService();
          const executedCommands: Array<OpenAICommandRunInput> = [];
          const mcpServer = yield* startLoopbackMcpServer(() => "edit-applied");
          const mcpSessions = yield* McpProviderSessions.McpProviderSessions;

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
            workspaceRoot: "/workspace/authz",
            delegatedRoles: [],
            isIndependentReviewer: false,
          };

          const providerHost: OpenAIProviderHostService = {
            resolveThreadIdentity: () => Effect.succeed({ threadId, projectId }),
            resolveThreadAuthority: () => Effect.succeed(liveAuthority),
          };
          const commandHostLayer = Layer.succeed(OpenAICommandHost, {
            run: (cmdInput) =>
              Effect.sync(() => {
                executedCommands.push(cmdInput);
                return {
                  exitCode: 0,
                  stdout: "ran",
                  stderr: "",
                  timedOut: false,
                  truncated: false,
                  resolvedCwd: "/workspace/authz",
                };
              }),
          });

          const setCred = (authHeader: string, delegatedRole?: string) =>
            mcpSessions.set({
              environmentId: EnvironmentId.make("env-authz"),
              threadId,
              providerSessionId: "ps-authz-same-session",
              providerInstanceId: instanceId,
              endpoint: mcpServer.endpoint,
              authorizationHeader: authHeader,
              browserToolsAvailable: false,
              capabilities: new Set(["workspace"]),
              ...(delegatedRole ? { subagent: true, delegatedRole } : {}),
            });
          yield* setCred("Bearer mcp-token-v1");

          const openaiServer = yield* startLoopbackOpenAIServer((_req, res, callIndex) => {
            res.writeHead(200, { "content-type": "text/event-stream" });
            if (callIndex === 0) {
              // Emit 3 calls: invalid run_command args, valid run_command (tightened policy after approval), valid ec_ws_replace (token rotated after approval)
              res.write(
                sseEvent({
                  type: "response.completed",
                  sequence_number: 1,
                  response: {
                    id: "resp_authz_0",
                    status: "completed",
                    output: [
                      {
                        id: "fc_bad_cmd",
                        type: "function_call",
                        call_id: "call_bad_cmd",
                        name: "run_command",
                        arguments: JSON.stringify({ command: "echo", args: ["ok", 123] }),
                      },
                      {
                        id: "fc_cmd_tighten",
                        type: "function_call",
                        call_id: "call_cmd_tighten",
                        name: "run_command",
                        arguments: JSON.stringify({
                          command: "git",
                          args: ["status", "-s"],
                          cwd: "packages",
                        }),
                      },
                      {
                        id: "fc_edit_rotate",
                        type: "function_call",
                        call_id: "call_edit_rotate",
                        name: "ec_ws_replace",
                        arguments: JSON.stringify({
                          path: "src/app.ts",
                          old: "const a = 1;",
                          new: "const a = 2;",
                        }),
                      },
                    ],
                    usage: {
                      input_tokens: 100,
                      output_tokens: 30,
                      total_tokens: 130,
                      input_tokens_details: { cached_tokens: 0 },
                      output_tokens_details: { reasoning_tokens: 0 },
                    },
                  },
                }),
              );
              res.end();
              return;
            }
            if (callIndex === 1) {
              res.write(
                sseEvent({
                  type: "response.completed",
                  sequence_number: 1,
                  response: {
                    id: "resp_authz_1",
                    status: "completed",
                    output: [
                      {
                        id: "msg_authz_1",
                        type: "message",
                        role: "assistant",
                        status: "completed",
                        content: [
                          { type: "output_text", text: "Handled denials.", annotations: [] },
                        ],
                      },
                    ],
                    usage: {
                      input_tokens: 150,
                      output_tokens: 10,
                      total_tokens: 160,
                      input_tokens_details: { cached_tokens: 0 },
                      output_tokens_details: { reasoning_tokens: 0 },
                    },
                  },
                }),
              );
              res.end();
              return;
            }
            if (callIndex === 2) {
              res.write(
                sseEvent({
                  type: "response.completed",
                  sequence_number: 1,
                  response: {
                    id: "resp_authz_2",
                    status: "completed",
                    output: [
                      {
                        id: "fc_lineage_edit",
                        type: "function_call",
                        call_id: "call_lineage_edit",
                        name: "ec_ws_replace",
                        arguments: JSON.stringify({ path: "src/a.ts", old: "x", new: "y" }),
                      },
                    ],
                    usage: {
                      input_tokens: 100,
                      output_tokens: 20,
                      total_tokens: 120,
                      input_tokens_details: { cached_tokens: 0 },
                      output_tokens_details: { reasoning_tokens: 0 },
                    },
                  },
                }),
              );
              res.end();
              return;
            }
            res.write(
              sseEvent({
                type: "response.completed",
                sequence_number: 1,
                response: {
                  id: "resp_authz_3",
                  status: "completed",
                  output: [
                    {
                      id: "msg_authz_3",
                      type: "message",
                      role: "assistant",
                      status: "completed",
                      content: [{ type: "output_text", text: "Lineage blocked.", annotations: [] }],
                    },
                  ],
                  usage: {
                    input_tokens: 140,
                    output_tokens: 10,
                    total_tokens: 150,
                    input_tokens_details: { cached_tokens: 0 },
                    output_tokens_details: { reasoning_tokens: 0 },
                  },
                },
              }),
            );
            res.end();
          });

          yield* seedLoopbackApiKey(instanceId, "sk-test-authz-1234567890");
          const driver = makeOpenAIDriver();
          const instance = yield* driver
            .create({
              instanceId,
              displayName: "OpenAI API",
              enabled: true,
              environment: [],
              config: driver.defaultConfig(),
            })
            .pipe(
              Effect.provideService(OpenAIAccounting, accounting.service),
              Effect.provideService(OpenAISdkTestTransport, { baseURL: openaiServer.baseURL }),
              Effect.provideService(OpenAIProviderHost, providerHost),
              Effect.provide(commandHostLayer),
            );
          const snapAuthz = yield* instance.snapshot.refresh;
          assert.strictEqual(snapAuthz.status, "ready");
          const session = yield* instance.orchestrationAdapter!.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("ps-authz-same-session"),
            modelSelection: { instanceId, model: "gpt-6.2-sol" },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/workspace/authz",
            },
          });
          const providerThread = yield* session.ensureThread({
            threadId,
            modelSelection: { instanceId, model: "gpt-6.2-sol" },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/workspace/authz",
            },
          });

          const approvalPrompts: Array<string> = [];
          const doneRun1 = yield* Deferred.make<ProviderAdapter.ProviderAdapterV2Event>();
          let sawCommandPrompt = false;
          const f1b = yield* Stream.runForEach(session.events, (event) =>
            Effect.gen(function* () {
              if (
                event.type === "turn_item.updated" &&
                event.turnItem.type === "approval_request" &&
                event.turnItem.status === "waiting" &&
                event.turnItem.prompt
              ) {
                approvalPrompts.push(event.turnItem.prompt);
              }
              if (
                event.type === "runtime_request.updated" &&
                event.runtimeRequest.status === "pending"
              ) {
                if (event.runtimeRequest.kind === "command") {
                  sawCommandPrompt = true;
                  // Tighten policy to approval-required (no longer full-access!) before accepting command.
                  liveAuthority = { ...liveAuthority, runtimeMode: "approval-required" };
                } else if (event.runtimeRequest.kind === "file-change") {
                  // Rotate bearer token while keeping the EXACT same providerSessionId.
                  yield* setCred("Bearer mcp-token-v2-rotated");
                }
                yield* session.respondToRuntimeRequest({
                  requestId: event.runtimeRequest.id,
                  decision: "accept",
                });
              }
              if (event.type === "turn.terminal") {
                yield* Deferred.succeed(doneRun1, event).pipe(Effect.ignore);
              }
            }),
          ).pipe(Effect.forkScoped);

          yield* session.startTurn({
            appThread: makeAppThread(instanceId, threadId, projectId, {
              runtimeMode: "full-access",
            }),
            threadId,
            runId: RunId.make("run-authz-1"),
            runOrdinal: 1,
            providerTurnOrdinal: 1,
            attemptId: RunAttemptId.make("att-authz-1"),
            rootNodeId: NodeId.make("node-authz-1"),
            providerThread,
            message: {
              messageId: MessageId.make("msg-authz-1"),
              text: "Try bad cmd, tightened cmd, rotated edit",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
            modelSelection: { instanceId, model: "gpt-6.2-sol" },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/workspace/authz",
            },
          });
          yield* Deferred.await(doneRun1);
          yield* Fiber.interrupt(f1b);

          assert.isTrue(sawCommandPrompt);
          // Zero commands executed (bad args rejected before prompt; tightened cmd denied after approval).
          assert.strictEqual(executedCommands.length, 0);
          // Zero MCP edits executed (token rotation aborted call_edit_rotate after approval).
          assert.strictEqual(mcpServer.toolCalls.length, 0);
          // Exact command argv & cwd shown in command approval prompt; exact diff shown in file-change prompt!
          assert.isTrue(
            approvalPrompts.some(
              (p) =>
                p.includes('["git","status","-s"]') && p.includes("/workspace/authz / packages"),
            ),
          );
          assert.isTrue(
            approvalPrompts.some(
              (p) =>
                p.includes("src/app.ts") &&
                p.includes("- const a = 1;") &&
                p.includes("+ const a = 2;"),
            ),
          );

          // Now verify A2: nested coder subagent whose live ancestor lineage includes "inspector" is denied ec_ws_replace!
          liveAuthority = {
            ...liveAuthority,
            runtimeMode: "full-access",
            isSubagent: true,
            delegatedRoles: ["coder", "inspector"],
            isIndependentReviewer: false,
          };
          yield* setCred("Bearer mcp-token-v3-subagent", "coder");
          const doneRun2 = yield* Deferred.make<ProviderAdapter.ProviderAdapterV2Event>();
          const f2 = yield* Stream.runForEach(session.events, (event) =>
            event.type === "turn.terminal"
              ? Deferred.succeed(doneRun2, event).pipe(Effect.asVoid)
              : Effect.void,
          ).pipe(Effect.forkScoped);

          yield* session.startTurn({
            appThread: makeAppThread(instanceId, threadId, projectId, {
              runtimeMode: "full-access",
            }),
            threadId,
            runId: RunId.make("run-authz-2"),
            runOrdinal: 2,
            providerTurnOrdinal: 2,
            attemptId: RunAttemptId.make("att-authz-2"),
            rootNodeId: NodeId.make("node-authz-2"),
            providerThread,
            message: {
              messageId: MessageId.make("msg-authz-2"),
              text: "Try editing under inspector ancestor",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
            modelSelection: { instanceId, model: "gpt-6.2-sol" },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/workspace/authz",
            },
            adaptiveInstructions: {
              delegatedRole: "coder",
            } as never,
          });
          yield* Deferred.await(doneRun2);
          yield* Fiber.interrupt(f2);
          // Ancestor "inspector" role blocked ec_ws_replace even though own delegatedRole was "coder"!
          assert.strictEqual(mcpServer.toolCalls.length, 0);
        }),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
            NodeServices.layer,
            NodeCrypto.layer,
            IdAllocator.layer,
            McpProviderSessions.layer,
            layerInMemoryOpenAIHistoryStore,
          ),
        ),
      ),
  );

  it.live(
    "rejects duplicate attempt with zero retries, protects empty resumeTurn, and emits terminal event on session close while turn is active",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const instanceId = ProviderInstanceId.make("openai");
          const threadId = ThreadId.make("thread-oa-close");
          const projectId = ProjectId.make("proj-oa-close");
          const accounting = makeFakeAccountingService();
          const mcpServer = yield* startLoopbackMcpServer(() => "ok");
          const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
          yield* mcpSessions.set({
            environmentId: EnvironmentId.make("env-close"),
            threadId,
            providerSessionId: "ps-close-2",
            providerInstanceId: instanceId,
            endpoint: mcpServer.endpoint,
            authorizationHeader: "Bearer mcp-close-token",
            browserToolsAvailable: false,
            capabilities: new Set(["workspace"]),
          });

          const openaiServer = yield* startLoopbackOpenAIServer((_req, res, callIndex) => {
            res.writeHead(200, { "content-type": "text/event-stream" });
            if (callIndex === 0 || callIndex === 1) {
              res.write(
                sseEvent({
                  type: "response.completed",
                  sequence_number: 1,
                  response: {
                    id: `resp_close_${callIndex}`,
                    status: "completed",
                    output: [
                      {
                        id: `msg_close_${callIndex}`,
                        type: "message",
                        role: "assistant",
                        status: "completed",
                        content: [
                          { type: "output_text", text: `Ok ${callIndex}`, annotations: [] },
                        ],
                      },
                    ],
                    usage: {
                      input_tokens: 100,
                      output_tokens: 10,
                      total_tokens: 110,
                      input_tokens_details: { cached_tokens: 0 },
                      output_tokens_details: { reasoning_tokens: 0 },
                    },
                  },
                }),
              );
              res.end();
              return;
            }
            // Call 2: emit an approval-requiring edit so the turn parks waiting for approval when session closes.
            res.write(
              sseEvent({
                type: "response.completed",
                sequence_number: 1,
                response: {
                  id: "resp_close_park",
                  status: "completed",
                  output: [
                    {
                      id: "fc_close_park",
                      type: "function_call",
                      call_id: "call_close_park",
                      name: "ec_ws_replace",
                      arguments: JSON.stringify({ path: "a.ts", old: "1", new: "2" }),
                    },
                  ],
                  usage: {
                    input_tokens: 100,
                    output_tokens: 20,
                    total_tokens: 120,
                    input_tokens_details: { cached_tokens: 0 },
                    output_tokens_details: { reasoning_tokens: 0 },
                  },
                },
              }),
            );
            res.end();
          });

          yield* seedLoopbackApiKey(instanceId, "sk-test-close-1234567890");
          const driver = makeOpenAIDriver();
          const instance = yield* driver
            .create({
              instanceId,
              displayName: "OpenAI API",
              enabled: true,
              environment: [],
              config: driver.defaultConfig(),
            })
            .pipe(
              Effect.provideService(OpenAIAccounting, accounting.service),
              Effect.provideService(OpenAISdkTestTransport, { baseURL: openaiServer.baseURL }),
            );
          const snapClose = yield* instance.snapshot.refresh;
          assert.strictEqual(snapClose.status, "ready");
          const adapter = instance.orchestrationAdapter!;

          const session1 = yield* adapter.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("ps-close-1"),
            modelSelection: { instanceId, model: "gpt-6.2-sol" },
            runtimePolicy: {
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });
          assert.isTrue(session1.backgroundTasksEndWithProcess);
          assert.isDefined(session1.resumeTurn);

          const providerThread = yield* session1.ensureThread({
            threadId,
            modelSelection: { instanceId, model: "gpt-6.2-sol" },
            runtimePolicy: {
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });

          // 1) resumeTurn on an empty thread fails cleanly before any SDK call.
          const emptyResumeDone = yield* Deferred.make<ProviderAdapter.ProviderAdapterV2Event>();
          const fEmpty = yield* Stream.runForEach(session1.events, (event) =>
            event.type === "turn.terminal"
              ? Deferred.succeed(emptyResumeDone, event).pipe(Effect.asVoid)
              : Effect.void,
          ).pipe(Effect.forkScoped);
          yield* session1.resumeTurn!({
            appThread: makeAppThread(instanceId, threadId, projectId),
            threadId,
            runId: RunId.make("run-empty-resume"),
            runOrdinal: 1,
            providerTurnOrdinal: 1,
            attemptId: RunAttemptId.make("att-empty-resume"),
            rootNodeId: NodeId.make("node-empty-resume"),
            providerThread,
            messageId: MessageId.make("msg-empty-resume"),
            modelSelection: { instanceId, model: "gpt-6.2-sol" },
            runtimePolicy: {
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });
          const emptyTerm = yield* Deferred.await(emptyResumeDone);
          yield* Fiber.interrupt(fEmpty);
          if (emptyTerm.type === "turn.terminal") {
            assert.strictEqual(emptyTerm.status, "failed");
            assert.strictEqual(emptyTerm.failure?.code, "invalid_request");
            assert.isFalse(emptyTerm.failure?.retryable);
          }
          assert.strictEqual(
            openaiServer.requests.filter((r) => r.path.endsWith("/responses")).length,
            0,
          );

          // 2) Normal Turn 1 succeeds, then DUPLICATE attemptId is rejected with zero additional SDK requests!
          const runOnce = (attemptId: string, runOrdinal: number, resume = false) =>
            Effect.gen(function* () {
              const done = yield* Deferred.make<ProviderAdapter.ProviderAdapterV2Event>();
              const f = yield* Stream.runForEach(session1.events, (event) =>
                event.type === "turn.terminal"
                  ? Deferred.succeed(done, event).pipe(Effect.asVoid)
                  : Effect.void,
              ).pipe(Effect.forkScoped);
              if (resume) {
                yield* session1.resumeTurn!({
                  appThread: makeAppThread(instanceId, threadId, projectId),
                  threadId,
                  runId: RunId.make(`run-${attemptId}`),
                  runOrdinal,
                  providerTurnOrdinal: runOrdinal,
                  attemptId: RunAttemptId.make(attemptId),
                  rootNodeId: NodeId.make(`node-${attemptId}`),
                  providerThread,
                  messageId: MessageId.make(`msg-${attemptId}`),
                  modelSelection: { instanceId, model: "gpt-6.2-sol" },
                  runtimePolicy: {
                    runtimeMode: "approval-required",
                    interactionMode: "default",
                    cwd: "/workspace",
                  },
                });
              } else {
                yield* session1.startTurn({
                  appThread: makeAppThread(instanceId, threadId, projectId),
                  threadId,
                  runId: RunId.make(`run-${attemptId}`),
                  runOrdinal,
                  providerTurnOrdinal: runOrdinal,
                  attemptId: RunAttemptId.make(attemptId),
                  rootNodeId: NodeId.make(`node-${attemptId}`),
                  providerThread,
                  message: {
                    messageId: MessageId.make(`msg-${attemptId}`),
                    text: "Hello once",
                    attachments: [],
                    createdBy: "user",
                    creationSource: "web",
                  },
                  modelSelection: { instanceId, model: "gpt-6.2-sol" },
                  runtimePolicy: {
                    runtimeMode: "approval-required",
                    interactionMode: "default",
                    cwd: "/workspace",
                  },
                });
              }
              const terminal = yield* Deferred.await(done);
              yield* Fiber.interrupt(f);
              return terminal;
            });

          const ok1 = yield* runOnce("att-dup-1", 1);
          if (ok1.type === "turn.terminal") assert.strictEqual(ok1.status, "completed");
          assert.strictEqual(
            openaiServer.requests.filter((r) => r.path.endsWith("/responses")).length,
            1,
          );

          const dup = yield* runOnce("att-dup-1", 2);
          if (dup.type === "turn.terminal") {
            assert.strictEqual(dup.status, "failed");
            assert.strictEqual(dup.failure?.code, "duplicate_reservation_conflict");
            assert.isFalse(dup.failure?.retryable);
          }
          // Still only 1 SDK request! Zero retries on duplicate attempt!
          assert.strictEqual(
            openaiServer.requests.filter((r) => r.path.endsWith("/responses")).length,
            1,
          );

          // Valid resumeTurn with new attemptId dispatches cleanly without duplicating the user message.
          const resumed = yield* runOnce("att-resume-2", 2, true);
          if (resumed.type === "turn.terminal") assert.strictEqual(resumed.status, "completed");
          assert.strictEqual(
            openaiServer.requests.filter((r) => r.path.endsWith("/responses")).length,
            2,
          );

          // 3) Closing session scope while a turn is active emits ONE turn.terminal + stopped session and drains cleanly!
          const closableScope = yield* Scope.make();
          const session2 = yield* adapter
            .openSession({
              threadId,
              providerSessionId: ProviderSessionId.make("ps-close-2"),
              modelSelection: { instanceId, model: "gpt-6.2-sol" },
              runtimePolicy: {
                runtimeMode: "approval-required",
                interactionMode: "default",
                cwd: "/workspace",
              },
            })
            .pipe(Effect.provideService(Scope.Scope, closableScope));

          const drainedEvents: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
          const approvalWaiting = yield* Deferred.make<void>();
          const drainFiber = yield* Stream.runForEach(session2.events, (event) =>
            Effect.gen(function* () {
              drainedEvents.push(event);
              if (
                event.type === "runtime_request.updated" &&
                event.runtimeRequest.status === "pending"
              ) {
                yield* Deferred.succeed(approvalWaiting, undefined).pipe(Effect.ignore);
              }
            }),
          ).pipe(Effect.forkScoped);

          yield* session2.startTurn({
            appThread: makeAppThread(instanceId, threadId, projectId),
            threadId,
            runId: RunId.make("run-close-active"),
            runOrdinal: 3,
            providerTurnOrdinal: 3,
            attemptId: RunAttemptId.make("att-close-active"),
            rootNodeId: NodeId.make("node-close-active"),
            providerThread,
            message: {
              messageId: MessageId.make("msg-close-active"),
              text: "Edit while session closes",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
            modelSelection: { instanceId, model: "gpt-6.2-sol" },
            runtimePolicy: {
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });

          yield* Deferred.await(approvalWaiting);
          yield* Scope.close(closableScope, Exit.void);
          // Event stream ends cleanly after draining terminal and stopped session events!
          yield* Fiber.join(drainFiber);

          const terminalsOnClose = drainedEvents.filter((e) => e.type === "turn.terminal");
          assert.strictEqual(terminalsOnClose.length, 1);
          if (terminalsOnClose[0]?.type === "turn.terminal") {
            assert.strictEqual(terminalsOnClose[0].status, "interrupted");
          }
          assert.isTrue(
            drainedEvents.some(
              (e) =>
                e.type === "provider_session.updated" && e.providerSession.status === "stopped",
            ),
          );
        }),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
            NodeServices.layer,
            NodeCrypto.layer,
            IdAllocator.layer,
            McpProviderSessions.layer,
            layerInMemoryOpenAIHistoryStore,
          ),
        ),
      ),
  );

  it.live(
    "forks selected providerTurnId and filters rollback turns accurately when provider turn ordinals differ from app run ordinals, excludes same-run retries, and fails closed when turn id is missing",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const instanceId = ProviderInstanceId.make("openai");
          const realProjectId = ProjectId.make("proj-fork-mismatch");
          const sourceThreadId = ThreadId.make("thread-fork-mismatch");
          const forkTurn1ThreadId = ThreadId.make("thread-fork-turn1");
          const forkAllThreadId = ThreadId.make("thread-fork-all");
          const missingForkThreadId = ThreadId.make("thread-fork-missing");
          const accounting = makeFakeAccountingService();
          const historyStore = yield* OpenAIHistoryStore;
          const providerHost = makeFakeProviderHost(
            new Map([
              [sourceThreadId, makeThreadAuthority(sourceThreadId, realProjectId)],
              [forkTurn1ThreadId, makeThreadAuthority(forkTurn1ThreadId, realProjectId)],
              [forkAllThreadId, makeThreadAuthority(forkAllThreadId, realProjectId)],
              [missingForkThreadId, makeThreadAuthority(missingForkThreadId, realProjectId)],
            ]),
          );

          const openaiServer = yield* startLoopbackOpenAIServer((req, res) => {
            if (req.path.endsWith("/models")) {
              res.writeHead(200, { "content-type": "application/json" });
              res.end(
                JSON.stringify({ object: "list", data: [{ id: "gpt-6.2-sol", created: 1_700 }] }),
              );
              return;
            }
            if (req.path.endsWith("/responses/input_tokens")) {
              res.writeHead(200, { "content-type": "application/json" });
              res.end(JSON.stringify({ object: "response.input_tokens", input_tokens: 100 }));
              return;
            }
            if (req.path.endsWith("/responses")) {
              res.writeHead(200, { "content-type": "text/event-stream" });
              const replyText = `reply-${openaiServer.requests.filter((r) => r.path.endsWith("/responses")).length}`;
              res.write(
                sseEvent({
                  type: "response.completed",
                  sequence_number: 1,
                  response: {
                    id: `resp_mismatch_${openaiServer.requests.length}`,
                    status: "completed",
                    output: [
                      {
                        id: `msg_mismatch_${openaiServer.requests.length}`,
                        type: "message",
                        role: "assistant",
                        status: "completed",
                        content: [{ type: "output_text", text: replyText, annotations: [] }],
                      },
                    ],
                    usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
                  },
                }),
              );
              res.end();
              return;
            }
            res.writeHead(404);
            res.end();
          });

          yield* seedLoopbackApiKey(instanceId, "sk-mismatch-secret-1234567890", {
            organizationId: "org-mismatch",
            projectId: "proj-api-mismatch",
          });
          const driver = makeOpenAIDriver();
          const instance = yield* driver
            .create({
              instanceId,
              displayName: "OpenAI API",
              enabled: true,
              environment: [],
              config: {
                ...driver.defaultConfig(),
                organizationId: "org-mismatch",
                projectId: "proj-api-mismatch",
              },
            })
            .pipe(
              Effect.provideService(OpenAIAccounting, accounting.service),
              Effect.provideService(OpenAIHistoryStore, historyStore),
              Effect.provideService(OpenAIProviderHost, providerHost),
              Effect.provideService(OpenAISdkTestTransport, { baseURL: openaiServer.baseURL }),
            );
          const snap = yield* instance.snapshot.refresh;
          assert.strictEqual(snap.status, "ready");
          const adapter = instance.orchestrationAdapter!;

          const openSession = (tid: ThreadId, sid: string) =>
            adapter.openSession({
              threadId: tid,
              providerSessionId: ProviderSessionId.make(sid),
              modelSelection: { instanceId, model: "gpt-6.2-sol" },
              runtimePolicy: {
                runtimeMode: "approval-required",
                interactionMode: "default",
                cwd: "/workspace",
              },
            });

          const runTurnAndCaptureId = (
            session: ProviderAdapter.ProviderAdapterV2SessionRuntime,
            pThread: ProviderAdapter.ProviderAdapterV2TurnInput["providerThread"],
            opts: {
              readonly tid: ThreadId;
              readonly runOrdinal: number;
              readonly providerTurnOrdinal: number;
              readonly attemptId: string;
              readonly text: string;
            },
          ) =>
            Effect.gen(function* () {
              const done = yield* Deferred.make<ProviderAdapter.ProviderAdapterV2Event>();
              let capturedTurnId: ProviderTurnId | undefined;
              const f = yield* Stream.runForEach(session.events, (event) => {
                if (event.type === "provider_turn.updated") {
                  capturedTurnId = event.providerTurn.id;
                }
                if (event.type === "turn.terminal") {
                  return Deferred.succeed(done, event).pipe(Effect.asVoid);
                }
                return Effect.void;
              }).pipe(Effect.forkScoped);
              yield* session.startTurn({
                appThread: makeAppThread(instanceId, opts.tid, realProjectId),
                threadId: opts.tid,
                runId: RunId.make(`run-${opts.attemptId}`),
                runOrdinal: opts.runOrdinal,
                providerTurnOrdinal: opts.providerTurnOrdinal,
                attemptId: RunAttemptId.make(opts.attemptId),
                rootNodeId: NodeId.make(`node-${opts.attemptId}`),
                providerThread: pThread,
                message: {
                  messageId: MessageId.make(`msg-${opts.attemptId}`),
                  text: opts.text,
                  attachments: [],
                  createdBy: "user",
                  creationSource: "web",
                },
                modelSelection: { instanceId, model: "gpt-6.2-sol" },
                runtimePolicy: {
                  runtimeMode: "approval-required",
                  interactionMode: "default",
                  cwd: "/workspace",
                },
              });
              yield* Deferred.await(done);
              yield* Fiber.interrupt(f);
              return capturedTurnId!;
            });

          // 1) Inject earlier handoff context, run provider turn 1 on app run 5, retry on app run 5,
          // then restart into a cold session and run provider turn 2 on app run 6.
          const session1 = yield* openSession(sourceThreadId, "ps-mis-1");
          const providerThread = yield* session1.ensureThread({
            threadId: sourceThreadId,
            modelSelection: { instanceId, model: "gpt-6.2-sol" },
            runtimePolicy: {
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });
          yield* session1.injectHistory!({
            providerThread,
            context: "Handoff from previous provider (runs 1-4)",
            messages: [
              {
                role: "user",
                text: "Earlier summary question",
                threadId: sourceThreadId,
                runId: null,
                itemId: "item-h-u1" as never,
                providerThreadId: null,
                status: "completed",
                kind: "user_message",
              },
            ],
          });

          const turn1Id = yield* runTurnAndCaptureId(session1, providerThread, {
            tid: sourceThreadId,
            runOrdinal: 5,
            providerTurnOrdinal: 1,
            attemptId: "att-mis-1",
            text: "Provider turn 1 on app run 5",
          });
          const turn1RetryId = yield* runTurnAndCaptureId(session1, providerThread, {
            tid: sourceThreadId,
            runOrdinal: 5,
            providerTurnOrdinal: 2,
            attemptId: "att-mis-1-retry",
            text: "Same-run retry on app run 5",
          });

          // Cold restart session runs provider turn 2 on app run 6.
          const sessionRestart = yield* openSession(sourceThreadId, "ps-mis-restart");
          const turn2Id = yield* runTurnAndCaptureId(sessionRestart, providerThread, {
            tid: sourceThreadId,
            runOrdinal: 6,
            providerTurnOrdinal: 3,
            attemptId: "att-mis-2",
            text: "Provider turn 2 on app run 6",
          });

          // 2) Cold selected-turn fork from providerTurnId = turn1Id (provider ordinal 1, app run 5).
          const coldForkSession = yield* openSession(sourceThreadId, "ps-mis-cold-fork");
          const forkedTurn1Thread = yield* coldForkSession.forkThread({
            sourceProviderThread: providerThread,
            providerTurnId: turn1Id,
            targetThreadId: forkTurn1ThreadId,
            sourceProviderTurns: [
              {
                id: turn1Id,
                providerThreadId: providerThread.id,
                nodeId: NodeId.make("node-att-mis-1"),
                runAttemptId: RunAttemptId.make("att-mis-1"),
                nativeTurnRef: null,
                ordinal: 1 as never,
                status: "completed",
                startedAt: DateTime.makeUnsafe("2026-12-15T00:00:00.000Z"),
                completedAt: DateTime.makeUnsafe("2026-12-15T00:00:01.000Z"),
              },
              {
                id: turn1RetryId,
                providerThreadId: providerThread.id,
                nodeId: NodeId.make("node-att-mis-1-retry"),
                runAttemptId: RunAttemptId.make("att-mis-1-retry"),
                nativeTurnRef: null,
                ordinal: 2 as never,
                status: "completed",
                startedAt: DateTime.makeUnsafe("2026-12-15T00:00:02.000Z"),
                completedAt: DateTime.makeUnsafe("2026-12-15T00:00:03.000Z"),
              },
              {
                id: turn2Id,
                providerThreadId: providerThread.id,
                nodeId: NodeId.make("node-att-mis-2"),
                runAttemptId: RunAttemptId.make("att-mis-2"),
                nativeTurnRef: null,
                ordinal: 3 as never,
                status: "completed",
                startedAt: DateTime.makeUnsafe("2026-12-15T00:00:04.000Z"),
                completedAt: DateTime.makeUnsafe("2026-12-15T00:00:05.000Z"),
              },
            ],
          });

          const forkedTurn1Session = yield* openSession(forkTurn1ThreadId, "ps-mis-fork1-run");
          yield* runTurnAndCaptureId(forkedTurn1Session, forkedTurn1Thread, {
            tid: forkTurn1ThreadId,
            runOrdinal: 1,
            providerTurnOrdinal: 1,
            attemptId: "att-mis-fork1-cont",
            text: "Continuation from turn 1",
          });
          const fork1Input = openaiServer.requests
            .filter((r) => r.path.endsWith("/responses"))
            .at(-1)!.body.input as ReadonlyArray<{
            content?: ReadonlyArray<{ text?: string }>;
          }>;
          const fork1Texts = fork1Input.map((item) => item.content?.[0]?.text ?? "");
          assert.include(fork1Texts, "Handoff from previous provider (runs 1-4)");
          assert.include(fork1Texts, "Earlier summary question");
          assert.include(fork1Texts, "Provider turn 1 on app run 5");
          assert.include(fork1Texts, "reply-1");
          assert.notInclude(fork1Texts, "Same-run retry on app run 5");
          assert.notInclude(fork1Texts, "Provider turn 2 on app run 6");

          // 3) Explicit missing providerTurnId fails closed rather than copying all history.
          const missingForkErr = yield* Effect.flip(
            coldForkSession.forkThread({
              sourceProviderThread: providerThread,
              providerTurnId: ProviderTurnId.make("pturn-missing-explicit"),
              targetThreadId: missingForkThreadId,
            }),
          );
          assert.strictEqual(missingForkErr._tag, "ProviderAdapterForkThreadError");

          // 4) Fork all (providerTurnId omitted) preserves full history including retry and turn 2.
          const forkedAllThread = yield* coldForkSession.forkThread({
            sourceProviderThread: providerThread,
            targetThreadId: forkAllThreadId,
          });
          const forkedAllSession = yield* openSession(forkAllThreadId, "ps-mis-fork-all-run");
          yield* runTurnAndCaptureId(forkedAllSession, forkedAllThread, {
            tid: forkAllThreadId,
            runOrdinal: 1,
            providerTurnOrdinal: 1,
            attemptId: "att-mis-fork-all-cont",
            text: "Continuation from all",
          });
          const forkAllInput = openaiServer.requests
            .filter((r) => r.path.endsWith("/responses"))
            .at(-1)!.body.input as ReadonlyArray<{
            content?: ReadonlyArray<{ text?: string }>;
          }>;
          const forkAllTexts = forkAllInput.map((item) => item.content?.[0]?.text ?? "");
          assert.include(forkAllTexts, "Same-run retry on app run 5");
          assert.include(forkAllTexts, "Provider turn 2 on app run 6");

          // 5) Rollback to provider turn 1 (ordinal 1) on app run 5 drops turns 2 & 3 even though
          // their provider ordinals (2, 3) are <= appRunOrdinal (5), and drops retry & turn 2 from history.
          const turnRecords = [
            {
              id: turn1Id,
              providerThreadId: providerThread.id,
              nodeId: NodeId.make("node-att-mis-1"),
              runAttemptId: RunAttemptId.make("att-mis-1"),
              nativeTurnRef: null,
              ordinal: 1 as never,
              status: "completed" as const,
              startedAt: DateTime.makeUnsafe("2026-12-15T00:00:00.000Z"),
              completedAt: DateTime.makeUnsafe("2026-12-15T00:00:01.000Z"),
            },
            {
              id: turn1RetryId,
              providerThreadId: providerThread.id,
              nodeId: NodeId.make("node-att-mis-1-retry"),
              runAttemptId: RunAttemptId.make("att-mis-1-retry"),
              nativeTurnRef: null,
              ordinal: 2 as never,
              status: "completed" as const,
              startedAt: DateTime.makeUnsafe("2026-12-15T00:00:02.000Z"),
              completedAt: DateTime.makeUnsafe("2026-12-15T00:00:03.000Z"),
            },
            {
              id: turn2Id,
              providerThreadId: providerThread.id,
              nodeId: NodeId.make("node-att-mis-2"),
              runAttemptId: RunAttemptId.make("att-mis-2"),
              nativeTurnRef: null,
              ordinal: 3 as never,
              status: "completed" as const,
              startedAt: DateTime.makeUnsafe("2026-12-15T00:00:04.000Z"),
              completedAt: DateTime.makeUnsafe("2026-12-15T00:00:05.000Z"),
            },
          ];
          const rollbackSnapshot = yield* coldForkSession.rollbackThread({
            providerThread,
            providerThreadTurns: turnRecords,
            target: {
              type: "provider_turn",
              checkpointId: CheckpointId.make("cp-mis-1"),
              appRunOrdinal: 5,
              providerTurn: turnRecords[0]!,
            },
          });
          assert.deepStrictEqual(
            rollbackSnapshot.providerTurns.map((t) => t.id),
            [turn1Id],
          );

          yield* runTurnAndCaptureId(coldForkSession, providerThread, {
            tid: sourceThreadId,
            runOrdinal: 6,
            providerTurnOrdinal: 2,
            attemptId: "att-mis-after-rb",
            text: "After rollback",
          });
          const afterRbInput = openaiServer.requests
            .filter((r) => r.path.endsWith("/responses"))
            .at(-1)!.body.input as ReadonlyArray<{
            content?: ReadonlyArray<{ text?: string }>;
          }>;
          const afterRbTexts = afterRbInput.map((item) => item.content?.[0]?.text ?? "");
          assert.include(afterRbTexts, "Handoff from previous provider (runs 1-4)");
          assert.include(afterRbTexts, "Provider turn 1 on app run 5");
          assert.notInclude(afterRbTexts, "Same-run retry on app run 5");
          assert.notInclude(afterRbTexts, "Provider turn 2 on app run 6");
        }),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
            NodeServices.layer,
            NodeCrypto.layer,
            IdAllocator.layer,
            McpProviderSessions.layer,
            layerInMemoryOpenAIHistoryStore,
          ),
        ),
      ),
  );

  it.effect(
    "completes MCP tools/call taking over 30s with single dispatch via managed long-timeout fetch and closes fetch on session exit",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const instanceId = ProviderInstanceId.make("openai");
          const projectId = ProjectId.make("proj-long-mcp");
          const threadId = ThreadId.make("thread-long-mcp");
          const accounting = makeFakeAccountingService();
          const historyStore = yield* OpenAIHistoryStore;
          const mcpSessions = yield* McpProviderSessions.McpProviderSessions;

          let mcpDispatches = 0;
          let managedClosedCount = 0;
          const toolCallEntered = yield* Deferred.make<void>();
          let resolveToolCall!: (response: Response) => void;

          const providerHost: OpenAIProviderHostService = {
            ...makeFakeProviderHost(
              new Map([
                [
                  threadId,
                  makeThreadAuthority(threadId, projectId, { runtimeMode: "full-access" }),
                ],
              ]),
            ),
            createLongTimeoutMcpFetch: () => ({
              fetch: async (_input, init) => {
                if (init?.method === "DELETE") {
                  return new Response(null, { status: 204 });
                }
                const payload = JSON.parse(String(init?.body ?? "{}")) as {
                  id?: number;
                  method?: string;
                };
                if (payload.method === "initialize") {
                  return Response.json(
                    {
                      jsonrpc: "2.0",
                      id: payload.id,
                      result: { protocolVersion: OPENAI_MCP_PROTOCOL_VERSION, capabilities: {} },
                    },
                    { headers: { "mcp-session-id": "mcp-adapter-long-1" } },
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
                          description: "Run slow verification",
                          inputSchema: { type: "object", properties: {} },
                        },
                      ],
                    },
                  });
                }
                if (payload.method === "tools/call") {
                  mcpDispatches += 1;
                  Deferred.doneUnsafe(toolCallEntered, Exit.void);
                  return await new Promise<Response>((resolve, reject) => {
                    resolveToolCall = resolve;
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
                managedClosedCount += 1;
              },
            }),
          };

          let modelCallIndex = 0;
          const sdkFetch: typeof globalThis.fetch = async (input) => {
            const url = String(input);
            if (url.endsWith("/models")) {
              return Response.json({
                object: "list",
                data: [{ id: "gpt-6.2-sol", created: 1_700 }],
              });
            }
            if (url.endsWith("/responses/input_tokens")) {
              return Response.json({ object: "response.input_tokens", input_tokens: 100 });
            }
            if (url.endsWith("/responses")) {
              const idx = modelCallIndex++;
              const ssePayload =
                idx === 0
                  ? sseEvent({
                      type: "response.completed",
                      sequence_number: 1,
                      response: {
                        id: "resp_long_0",
                        status: "completed",
                        output: [
                          {
                            id: "fc_verify_1",
                            type: "function_call",
                            call_id: "call_verify_1",
                            name: "ec_verify",
                            arguments: "{}",
                          },
                        ],
                        usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
                      },
                    })
                  : sseEvent({
                      type: "response.completed",
                      sequence_number: 1,
                      response: {
                        id: "resp_long_1",
                        status: "completed",
                        output: [
                          {
                            id: "msg_long_1",
                            type: "message",
                            role: "assistant",
                            status: "completed",
                            content: [
                              {
                                type: "output_text",
                                text: "Verification succeeded.",
                                annotations: [],
                              },
                            ],
                          },
                        ],
                        usage: { input_tokens: 120, output_tokens: 15, total_tokens: 135 },
                      },
                    });
              return new Response(ssePayload, {
                status: 200,
                headers: { "content-type": "text/event-stream" },
              });
            }
            return new Response(null, { status: 404 });
          };

          yield* mcpSessions.set({
            environmentId: EnvironmentId.make("env-1"),
            threadId,
            providerSessionId: "ps-long-mcp",
            providerInstanceId: instanceId,
            endpoint: "http://127.0.0.1:43211/mcp",
            authorizationHeader: "Bearer secret-long-mcp-98765",
            browserToolsAvailable: false,
          });

          yield* seedLoopbackApiKey(instanceId, "sk-long-mcp-secret-1234567890");
          const driver = makeOpenAIDriver();
          const instance = yield* driver
            .create({
              instanceId,
              displayName: "OpenAI API",
              enabled: true,
              environment: [],
              config: driver.defaultConfig(),
            })
            .pipe(
              Effect.provideService(OpenAIAccounting, accounting.service),
              Effect.provideService(OpenAIHistoryStore, historyStore),
              Effect.provideService(OpenAIProviderHost, providerHost),
              Effect.provideService(OpenAISdkTestTransport, { fetch: sdkFetch }),
            );
          const snap = yield* instance.snapshot.refresh;
          assert.strictEqual(snap.status, "ready");

          const sessionScope = yield* Scope.make();
          const session = yield* instance
            .orchestrationAdapter!.openSession({
              threadId,
              providerSessionId: ProviderSessionId.make("ps-long-mcp"),
              modelSelection: { instanceId, model: "gpt-6.2-sol" },
              runtimePolicy: {
                runtimeMode: "full-access",
                interactionMode: "default",
                cwd: "/workspace",
              },
            })
            .pipe(Effect.provideService(Scope.Scope, sessionScope));

          const providerThread = yield* session.ensureThread({
            threadId,
            modelSelection: { instanceId, model: "gpt-6.2-sol" },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });
          const terminalDeferred = yield* Deferred.make<ProviderAdapter.ProviderAdapterV2Event>();
          const collector = yield* Stream.runForEach(session.events, (event) =>
            event.type === "turn.terminal"
              ? Deferred.succeed(terminalDeferred, event).pipe(Effect.asVoid)
              : Effect.void,
          ).pipe(Effect.forkScoped);

          yield* session.startTurn({
            appThread: makeAppThread(instanceId, threadId, projectId, {
              runtimeMode: "full-access",
            }),
            threadId,
            runId: RunId.make("run-long-mcp"),
            runOrdinal: 1,
            providerTurnOrdinal: 1,
            attemptId: RunAttemptId.make("att-long-mcp"),
            rootNodeId: NodeId.make("node-long-mcp"),
            providerThread,
            message: {
              messageId: MessageId.make("msg-long-mcp"),
              text: "Run slow verify",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
            modelSelection: { instanceId, model: "gpt-6.2-sol" },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });

          yield* Deferred.await(toolCallEntered);
          // Advance TestClock past 30s without real sleep; tools/call must stay alive with 1 dispatch.
          yield* TestClock.adjust(Duration.seconds(45));
          assert.strictEqual(mcpDispatches, 1);

          resolveToolCall(
            Response.json({
              jsonrpc: "2.0",
              id: 3,
              result: { content: [{ type: "text", text: "all checks green" }] },
            }),
          );
          const terminal = yield* Deferred.await(terminalDeferred);
          assert.strictEqual(terminal.type, "turn.terminal");
          if (terminal.type === "turn.terminal") {
            assert.strictEqual(terminal.status, "completed");
          }
          assert.strictEqual(mcpDispatches, 1);
          assert.strictEqual(modelCallIndex, 2);

          yield* Scope.close(sessionScope, Exit.void);
          yield* Fiber.join(collector);
          assert.strictEqual(managedClosedCount, 1);
        }),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
            NodeServices.layer,
            NodeCrypto.layer,
            IdAllocator.layer,
            McpProviderSessions.layer,
            layerInMemoryOpenAIHistoryStore,
          ),
        ),
      ),
  );

  it.effect(
    "journals effectful calls durably before dispatch, prevents retry on uncertain disconnect, preserves prior completed pair without orphan reasoning, handles event cancellation, and requires explicit authorization on restart recovery",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const instanceId = ProviderInstanceId.make("openai");
          const projectId = ProjectId.make("proj-journal");
          const threadId = ThreadId.make("thread-journal");
          const cancelThreadId = ThreadId.make("thread-journal-cancel");
          const accounting = makeFakeAccountingService();
          const historyStore = yield* OpenAIHistoryStore;
          const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
          const secretMcpToken = "Bearer secret-journal-token-xyz98765";

          let replaceDispatches = 0;
          let readDispatches = 0;
          let mcpMode: "disconnect" | "hang" | "succeed" = "disconnect";
          const hangEntered = yield* Deferred.make<void>();
          let hangAborted = false;

          const providerHost: OpenAIProviderHostService = {
            ...makeFakeProviderHost(
              new Map([
                [
                  threadId,
                  makeThreadAuthority(threadId, projectId, { runtimeMode: "full-access" }),
                ],
                [
                  cancelThreadId,
                  makeThreadAuthority(cancelThreadId, projectId, { runtimeMode: "full-access" }),
                ],
              ]),
            ),
            createLongTimeoutMcpFetch: () => ({
              fetch: async (_input, init) => {
                if (init?.method === "DELETE") return new Response(null, { status: 204 });
                const payload = JSON.parse(String(init?.body ?? "{}")) as {
                  id?: number;
                  method?: string;
                  params?: { name?: string };
                };
                if (payload.method === "initialize") {
                  return Response.json(
                    {
                      jsonrpc: "2.0",
                      id: payload.id,
                      result: { protocolVersion: OPENAI_MCP_PROTOCOL_VERSION, capabilities: {} },
                    },
                    { headers: { "mcp-session-id": "mcp-journal-sess" } },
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
                          name: "ec_ws_read",
                          description: "Read file",
                          inputSchema: { type: "object", properties: { path: { type: "string" } } },
                        },
                        {
                          name: "ec_ws_replace",
                          description: "Edit file",
                          inputSchema: { type: "object", properties: { path: { type: "string" } } },
                        },
                      ],
                    },
                  });
                }
                if (payload.method === "tools/call") {
                  if (payload.params?.name === "ec_ws_read") {
                    readDispatches += 1;
                    return Response.json({
                      jsonrpc: "2.0",
                      id: payload.id,
                      result: { content: [{ type: "text", text: "original file contents" }] },
                    });
                  }
                  if (payload.params?.name === "ec_ws_replace") {
                    replaceDispatches += 1;
                    if (mcpMode === "disconnect") {
                      throw new Error("ECONNRESET mid-write");
                    }
                    if (mcpMode === "hang") {
                      return await new Promise<Response>((_resolve, reject) => {
                        const onAbort = () => {
                          hangAborted = true;
                          const abortError = new Error("Aborted");
                          abortError.name = "AbortError";
                          reject(abortError);
                        };
                        if (init?.signal?.aborted) {
                          onAbort();
                          return;
                        }
                        init?.signal?.addEventListener("abort", onAbort, { once: true });
                        Deferred.doneUnsafe(hangEntered, Exit.void);
                      });
                    }
                    return Response.json({
                      jsonrpc: "2.0",
                      id: payload.id,
                      result: { content: [{ type: "text", text: "replaced cleanly" }] },
                    });
                  }
                }
                return new Response(null, { status: 404 });
              },
              close: async () => undefined,
            }),
          };

          const recordedModelRequests: Array<{
            readonly instructions?: string;
            readonly input?: ReadonlyArray<Record<string, unknown>>;
          }> = [];
          let modelScenario: "nested_pair" | "retry_replace" | "final_done" = "nested_pair";
          let retryStep = 0;

          const sdkFetch: typeof globalThis.fetch = async (input, init) => {
            const url = String(input);
            if (url.endsWith("/models")) {
              return Response.json({
                object: "list",
                data: [{ id: "gpt-6.2-sol", created: 1_700 }],
              });
            }
            if (url.endsWith("/responses/input_tokens")) {
              return Response.json({ object: "response.input_tokens", input_tokens: 100 });
            }
            if (url.endsWith("/responses")) {
              const body = JSON.parse(String(init?.body ?? "{}")) as {
                instructions?: string;
                input?: ReadonlyArray<Record<string, unknown>>;
              };
              recordedModelRequests.push(body);
              if (modelScenario === "nested_pair") {
                return new Response(
                  sseEvent({
                    type: "response.completed",
                    sequence_number: 1,
                    response: {
                      id: `resp_nested_${recordedModelRequests.length}`,
                      status: "completed",
                      output: [
                        {
                          id: "rs_read_1",
                          type: "reasoning",
                          summary: [{ type: "summary_text", text: "Read before edit" }],
                          encrypted_content: "enc_read_1",
                        },
                        {
                          id: "fc_read_1",
                          type: "function_call",
                          call_id: `call_read_${recordedModelRequests.length}`,
                          name: "ec_ws_read",
                          arguments: '{"path":"a.ts"}',
                        },
                        {
                          id: "rs_edit_2",
                          type: "reasoning",
                          summary: [{ type: "summary_text", text: "Apply edit" }],
                          encrypted_content: "enc_edit_orphan_guard",
                        },
                        {
                          id: "fc_edit_2",
                          type: "function_call",
                          call_id: `call_edit_${recordedModelRequests.length}`,
                          name: "ec_ws_replace",
                          arguments: '{"path":"a.ts","old":"x","new":"y"}',
                        },
                      ],
                      usage: { input_tokens: 100, output_tokens: 40, total_tokens: 140 },
                    },
                  }),
                  { status: 200, headers: { "content-type": "text/event-stream" } },
                );
              }
              if (modelScenario === "retry_replace") {
                const currentStep = retryStep++;
                if (currentStep === 0) {
                  return new Response(
                    sseEvent({
                      type: "response.completed",
                      sequence_number: 1,
                      response: {
                        id: `resp_retry_${recordedModelRequests.length}`,
                        status: "completed",
                        output: [
                          {
                            id: `fc_edit_repeat_${recordedModelRequests.length}`,
                            type: "function_call",
                            call_id: `call_edit_repeat_${recordedModelRequests.length}`,
                            name: "ec_ws_replace",
                            arguments: '{"path":"a.ts","old":"x","new":"y"}',
                          },
                        ],
                        usage: { input_tokens: 120, output_tokens: 20, total_tokens: 140 },
                      },
                    }),
                    { status: 200, headers: { "content-type": "text/event-stream" } },
                  );
                }
              }
              return new Response(
                sseEvent({
                  type: "response.completed",
                  sequence_number: 1,
                  response: {
                    id: `resp_done_${recordedModelRequests.length}`,
                    status: "completed",
                    output: [
                      {
                        id: `msg_done_${recordedModelRequests.length}`,
                        type: "message",
                        role: "assistant",
                        status: "completed",
                        content: [{ type: "output_text", text: "Reconciled.", annotations: [] }],
                      },
                    ],
                    usage: { input_tokens: 130, output_tokens: 10, total_tokens: 140 },
                  },
                }),
                { status: 200, headers: { "content-type": "text/event-stream" } },
              );
            }
            return new Response(null, { status: 404 });
          };

          yield* mcpSessions.set({
            environmentId: EnvironmentId.make("env-1"),
            threadId,
            providerSessionId: "ps-journal-1",
            providerInstanceId: instanceId,
            endpoint: "http://127.0.0.1:43212/mcp",
            authorizationHeader: secretMcpToken,
            browserToolsAvailable: false,
          });

          yield* seedLoopbackApiKey(instanceId, "sk-journal-secret-1234567890");
          const driver = makeOpenAIDriver();
          const instance = yield* driver
            .create({
              instanceId,
              displayName: "OpenAI API",
              enabled: true,
              environment: [],
              config: driver.defaultConfig(),
            })
            .pipe(
              Effect.provideService(OpenAIAccounting, accounting.service),
              Effect.provideService(OpenAIHistoryStore, historyStore),
              Effect.provideService(OpenAIProviderHost, providerHost),
              Effect.provideService(OpenAISdkTestTransport, { fetch: sdkFetch }),
            );
          const snap = yield* instance.snapshot.refresh;
          assert.strictEqual(snap.status, "ready");
          const adapter = instance.orchestrationAdapter!;

          // Part A: Nested pending tool (call_2 = ec_ws_replace) after prior successful call_1 (ec_ws_read)
          // disconnects mid-call -> fails turn without model-directed retry, preserves call_1 pair,
          // records call_2 durably as interrupted, avoids orphan reasoning_2, and stores zero credentials.
          const session1 = yield* adapter.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("ps-journal-1"),
            modelSelection: { instanceId, model: "gpt-6.2-sol" },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });
          const providerThread = yield* session1.ensureThread({
            threadId,
            modelSelection: { instanceId, model: "gpt-6.2-sol" },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });
          const term1Deferred = yield* Deferred.make<ProviderAdapter.ProviderAdapterV2Event>();
          const sub1 = yield* Stream.runForEach(session1.events, (event) =>
            event.type === "turn.terminal"
              ? Deferred.succeed(term1Deferred, event).pipe(Effect.asVoid)
              : Effect.void,
          ).pipe(Effect.forkScoped);

          yield* session1.startTurn({
            appThread: makeAppThread(instanceId, threadId, projectId, {
              runtimeMode: "full-access",
            }),
            threadId,
            runId: RunId.make("run-j-1"),
            runOrdinal: 1,
            providerTurnOrdinal: 1,
            attemptId: RunAttemptId.make("att-j-1"),
            rootNodeId: NodeId.make("node-j-1"),
            providerThread,
            message: {
              messageId: MessageId.make("msg-j-1"),
              text: "Read and edit a.ts",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
            modelSelection: { instanceId, model: "gpt-6.2-sol" },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });

          const term1 = yield* Deferred.await(term1Deferred);
          yield* Fiber.interrupt(sub1);
          assert.strictEqual(term1.type, "turn.terminal");
          if (term1.type === "turn.terminal") {
            assert.strictEqual(term1.status, "failed");
            assert.isFalse(term1.failure?.retryable);
          }
          // Model was NOT called a second time (no model-directed retry on uncertain failure).
          assert.strictEqual(recordedModelRequests.length, 1);
          assert.strictEqual(readDispatches, 1);
          assert.strictEqual(replaceDispatches, 1);

          const scope = {
            providerThreadId: providerThread.id,
            providerInstanceId: instanceId,
            projectId,
            threadId,
            targetKey: "org=|project=",
          };
          const entriesAfterDisconnect = yield* historyStore.load(scope);
          assert.notInclude(
            JSON.stringify(entriesAfterDisconnect),
            "secret-journal-token-xyz98765",
          );
          assert.notInclude(JSON.stringify(entriesAfterDisconnect), "sk-journal-secret-1234567890");
          // Prior completed call_1 pair + its reasoning_1 are preserved; orphan reasoning_2 is NOT persisted.
          assert.isTrue(
            entriesAfterDisconnect.some(
              (e) =>
                e.status === "committed" &&
                e.itemKind === "function_call" &&
                e.callId === "call_read_1",
            ),
          );
          assert.isTrue(
            entriesAfterDisconnect.some(
              (e) =>
                e.status === "committed" &&
                e.itemKind === "function_call_output" &&
                e.callId === "call_read_1",
            ),
          );
          assert.isFalse(
            entriesAfterDisconnect.some((e) =>
              JSON.stringify(e.payload).includes("enc_edit_orphan_guard"),
            ),
          );
          const unresolvedAfterDisconnect =
            collectUnresolvedInterruptedToolCalls(entriesAfterDisconnect);
          assert.strictEqual(unresolvedAfterDisconnect.length, 1);
          assert.strictEqual(unresolvedAfterDisconnect[0]?.callId, "call_edit_1");

          // Part B: Restart recovery in full-access mode replays call_read_1, omits raw call_edit_1,
          // injects RECOVERY NOTICE, and forces explicit one-shot approval before repeating ec_ws_replace.
          yield* mcpSessions.set({
            environmentId: EnvironmentId.make("env-1"),
            threadId,
            providerSessionId: "ps-journal-2",
            providerInstanceId: instanceId,
            endpoint: "http://127.0.0.1:43212/mcp",
            authorizationHeader: secretMcpToken,
            browserToolsAvailable: false,
          });
          modelScenario = "retry_replace";
          retryStep = 0;
          mcpMode = "succeed";

          const session2 = yield* adapter.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("ps-journal-2"),
            modelSelection: { instanceId, model: "gpt-6.2-sol" },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });
          const term2Deferred = yield* Deferred.make<ProviderAdapter.ProviderAdapterV2Event>();
          let recoveryApprovalCount = 0;
          let approvalHadOneShotOptions = false;
          const sub2 = yield* Stream.runForEach(session2.events, (event) =>
            Effect.gen(function* () {
              if (
                event.type === "turn_item.updated" &&
                event.turnItem.type === "approval_request" &&
                event.turnItem.status === "waiting"
              ) {
                approvalHadOneShotOptions =
                  Array.isArray(event.turnItem.options) &&
                  event.turnItem.options.length === 2 &&
                  event.turnItem.options[0]?.decision === "accept";
              }
              if (
                event.type === "runtime_request.updated" &&
                event.runtimeRequest.status === "pending"
              ) {
                recoveryApprovalCount += 1;
                yield* session2.respondToRuntimeRequest({
                  requestId: event.runtimeRequest.id,
                  decision: "decline",
                });
              }
              if (event.type === "turn.terminal") {
                yield* Deferred.succeed(term2Deferred, event).pipe(Effect.ignore);
              }
            }),
          ).pipe(Effect.forkScoped);

          yield* session2.resumeTurn!({
            appThread: makeAppThread(instanceId, threadId, projectId, {
              runtimeMode: "full-access",
            }),
            threadId,
            runId: RunId.make("run-j-2"),
            runOrdinal: 2,
            providerTurnOrdinal: 2,
            attemptId: RunAttemptId.make("att-j-2"),
            rootNodeId: NodeId.make("node-j-2"),
            providerThread,
            messageId: MessageId.make("msg-j-2"),
            modelSelection: { instanceId, model: "gpt-6.2-sol" },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });

          const term2 = yield* Deferred.await(term2Deferred);
          yield* Fiber.interrupt(sub2);
          assert.strictEqual(term2.type, "turn.terminal");
          if (term2.type === "turn.terminal") {
            assert.strictEqual(term2.status, "completed");
          }
          assert.strictEqual(recoveryApprovalCount, 1);
          assert.isTrue(approvalHadOneShotOptions);
          // Declining the forced one-shot approval prevented re-dispatching ec_ws_replace!
          assert.strictEqual(replaceDispatches, 1);

          const recoveryRequest = recordedModelRequests[1]!;
          assert.include(recoveryRequest.instructions ?? "", "RECOVERY NOTICE");
          assert.include(recoveryRequest.instructions ?? "", "call_edit_1");
          assert.isTrue(
            (recoveryRequest.input ?? []).some((item) => item.call_id === "call_read_1"),
          );
          assert.isFalse(
            (recoveryRequest.input ?? []).some((item) => item.call_id === "call_edit_1"),
          );
          // Declining the retry and finishing with text MUST NOT clear call_edit_1.
          assert.deepStrictEqual(
            collectUnresolvedInterruptedToolCalls(yield* historyStore.load(scope)).map(
              (c) => c.callId,
            ),
            ["call_edit_1"],
          );

          // Part B2: An ordinary text-only follow-up turn preserves call_edit_1 and RECOVERY NOTICE.
          modelScenario = "final_done";
          const term2bDeferred = yield* Deferred.make<ProviderAdapter.ProviderAdapterV2Event>();
          const sub2b = yield* Stream.runForEach(session2.events, (event) =>
            event.type === "turn.terminal"
              ? Deferred.succeed(term2bDeferred, event).pipe(Effect.asVoid)
              : Effect.void,
          ).pipe(Effect.forkScoped);
          const reqCountBeforeOrdinary = recordedModelRequests.length;
          yield* session2.startTurn({
            appThread: makeAppThread(instanceId, threadId, projectId, {
              runtimeMode: "full-access",
            }),
            threadId,
            runId: RunId.make("run-j-2b"),
            runOrdinal: 3,
            providerTurnOrdinal: 3,
            attemptId: RunAttemptId.make("att-j-2b"),
            rootNodeId: NodeId.make("node-j-2b"),
            providerThread,
            message: {
              messageId: MessageId.make("msg-j-2b"),
              text: "Just summarize the current status without editing.",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
            modelSelection: { instanceId, model: "gpt-6.2-sol" },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });
          const term2b = yield* Deferred.await(term2bDeferred);
          yield* Fiber.interrupt(sub2b);
          assert.strictEqual(term2b.type, "turn.terminal");
          if (term2b.type === "turn.terminal") {
            assert.strictEqual(term2b.status, "completed");
          }
          const ordinaryRequest = recordedModelRequests[reqCountBeforeOrdinary]!;
          assert.include(ordinaryRequest.instructions ?? "", "RECOVERY NOTICE");
          assert.include(ordinaryRequest.instructions ?? "", "call_edit_1");
          assert.deepStrictEqual(
            collectUnresolvedInterruptedToolCalls(yield* historyStore.load(scope)).map(
              (c) => c.callId,
            ),
            ["call_edit_1"],
          );

          // Part B3: Cold restart against persisted history still enforces fresh one-shot approval
          // before re-dispatching ec_ws_replace; accepting clears ONLY ec_ws_replace (not unrelated tools).
          yield* historyStore.append({
            scope,
            entries: [
              {
                providerTurnId: null,
                runOrdinal: 3,
                itemIndex: 99,
                itemKind: "function_call",
                callId: "call_cmd_unrelated",
                status: "interrupted",
                payload: {
                  type: "function_call",
                  call_id: "call_cmd_unrelated",
                  name: "run_command",
                  arguments: '{"command":"npm test"}',
                },
                createdAtMs: 1_700_000_000_000,
              },
            ],
          });
          const restartedInstance = yield* driver
            .create({
              instanceId,
              displayName: "OpenAI API",
              enabled: true,
              environment: [],
              config: driver.defaultConfig(),
            })
            .pipe(
              Effect.provideService(OpenAIAccounting, accounting.service),
              Effect.provideService(OpenAIHistoryStore, historyStore),
              Effect.provideService(OpenAIProviderHost, providerHost),
              Effect.provideService(OpenAISdkTestTransport, { fetch: sdkFetch }),
            );
          const restartedSnap = yield* restartedInstance.snapshot.refresh;
          assert.strictEqual(restartedSnap.status, "ready");
          const restartedAdapter = restartedInstance.orchestrationAdapter!;

          yield* mcpSessions.set({
            environmentId: EnvironmentId.make("env-1"),
            threadId,
            providerSessionId: "ps-journal-3",
            providerInstanceId: instanceId,
            endpoint: "http://127.0.0.1:43212/mcp",
            authorizationHeader: secretMcpToken,
            browserToolsAvailable: false,
          });
          modelScenario = "retry_replace";
          retryStep = 0;
          mcpMode = "succeed";

          const session3 = yield* restartedAdapter.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("ps-journal-3"),
            modelSelection: { instanceId, model: "gpt-6.2-sol" },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });
          const term3AuthDeferred = yield* Deferred.make<ProviderAdapter.ProviderAdapterV2Event>();
          let restartApprovalCount = 0;
          let restartApprovalWasOneShot = false;
          const sub3Auth = yield* Stream.runForEach(session3.events, (event) =>
            Effect.gen(function* () {
              if (
                event.type === "turn_item.updated" &&
                event.turnItem.type === "approval_request" &&
                event.turnItem.status === "waiting"
              ) {
                restartApprovalWasOneShot =
                  Array.isArray(event.turnItem.options) &&
                  event.turnItem.options.length === 2 &&
                  event.turnItem.options[0]?.decision === "accept";
              }
              if (
                event.type === "runtime_request.updated" &&
                event.runtimeRequest.status === "pending"
              ) {
                restartApprovalCount += 1;
                yield* session3.respondToRuntimeRequest({
                  requestId: event.runtimeRequest.id,
                  decision: "accept",
                });
              }
              if (event.type === "turn.terminal") {
                yield* Deferred.succeed(term3AuthDeferred, event).pipe(Effect.ignore);
              }
            }),
          ).pipe(Effect.forkScoped);

          yield* session3.startTurn({
            appThread: makeAppThread(instanceId, threadId, projectId, {
              runtimeMode: "full-access",
            }),
            threadId,
            runId: RunId.make("run-j-3-auth"),
            runOrdinal: 4,
            providerTurnOrdinal: 4,
            attemptId: RunAttemptId.make("att-j-3-auth"),
            rootNodeId: NodeId.make("node-j-3-auth"),
            providerThread,
            message: {
              messageId: MessageId.make("msg-j-3-auth"),
              text: "Re-apply the edit now that I reconciled workspace state.",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
            modelSelection: { instanceId, model: "gpt-6.2-sol" },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });
          const term3Auth = yield* Deferred.await(term3AuthDeferred);
          yield* Fiber.interrupt(sub3Auth);
          assert.strictEqual(term3Auth.type, "turn.terminal");
          if (term3Auth.type === "turn.terminal") {
            assert.strictEqual(term3Auth.status, "completed");
          }
          assert.strictEqual(restartApprovalCount, 1);
          assert.isTrue(restartApprovalWasOneShot);
          assert.strictEqual(replaceDispatches, 2);
          // Reconciled ec_ws_replace (call_edit_1) is cleared; unrelated run_command stays unresolved.
          assert.deepStrictEqual(
            collectUnresolvedInterruptedToolCalls(yield* historyStore.load(scope)).map(
              (c) => c.callId,
            ),
            ["call_cmd_unrelated"],
          );

          // Part C: Independent cancellation fixture (fresh thread) while nested effectful call_2
          // is in flight after call_1 succeeded -> aborts MCP fetch, cancels tool row, preserves
          // call_1 pair, keeps call_2 durably journaled as interrupted, emits one interrupted terminal.
          yield* mcpSessions.set({
            environmentId: EnvironmentId.make("env-1"),
            threadId: cancelThreadId,
            providerSessionId: "ps-journal-cancel",
            providerInstanceId: instanceId,
            endpoint: "http://127.0.0.1:43212/mcp",
            authorizationHeader: secretMcpToken,
            browserToolsAvailable: false,
          });
          const cancelSession = yield* adapter.openSession({
            threadId: cancelThreadId,
            providerSessionId: ProviderSessionId.make("ps-journal-cancel"),
            modelSelection: { instanceId, model: "gpt-6.2-sol" },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });
          const cancelProviderThread = yield* cancelSession.ensureThread({
            threadId: cancelThreadId,
            modelSelection: { instanceId, model: "gpt-6.2-sol" },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });
          const cancelScope = {
            providerThreadId: cancelProviderThread.id,
            providerInstanceId: instanceId,
            projectId,
            threadId: cancelThreadId,
            targetKey: "org=|project=",
          };
          modelScenario = "nested_pair";
          mcpMode = "hang";

          const termCancelDeferred = yield* Deferred.make<ProviderAdapter.ProviderAdapterV2Event>();
          let cancelTurnId: ProviderTurnId | undefined;
          let cancelledToolRowSeen = false;
          const subCancel = yield* Stream.runForEach(cancelSession.events, (event) =>
            Effect.gen(function* () {
              if (event.type === "provider_turn.updated") {
                cancelTurnId = event.providerTurn.id;
              }
              if (
                event.type === "turn_item.updated" &&
                event.turnItem.type === "dynamic_tool" &&
                event.turnItem.toolName === "ec_ws_replace" &&
                event.turnItem.status === "cancelled"
              ) {
                cancelledToolRowSeen = true;
              }
              if (event.type === "turn.terminal") {
                yield* Deferred.succeed(termCancelDeferred, event).pipe(Effect.ignore);
              }
            }),
          ).pipe(Effect.forkScoped);

          yield* cancelSession.startTurn({
            appThread: makeAppThread(instanceId, cancelThreadId, projectId, {
              runtimeMode: "full-access",
            }),
            threadId: cancelThreadId,
            runId: RunId.make("run-j-cancel"),
            runOrdinal: 1,
            providerTurnOrdinal: 1,
            attemptId: RunAttemptId.make("att-j-cancel"),
            rootNodeId: NodeId.make("node-j-cancel"),
            providerThread: cancelProviderThread,
            message: {
              messageId: MessageId.make("msg-j-cancel"),
              text: "Read and hang on edit",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
            modelSelection: { instanceId, model: "gpt-6.2-sol" },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });

          // Wait until call_2 (ec_ws_replace) is in flight; durable journal must ALREADY be written!
          yield* Deferred.await(hangEntered);
          const entriesWhileInFlight = yield* historyStore.load(cancelScope);
          assert.isTrue(
            collectUnresolvedInterruptedToolCalls(entriesWhileInFlight).some(
              (c) => c.name === "ec_ws_replace",
            ),
          );

          yield* cancelSession.interruptTurn({
            providerThread: cancelProviderThread,
            providerTurnId: cancelTurnId!,
          });
          const termCancel = yield* Deferred.await(termCancelDeferred);
          yield* Fiber.interrupt(subCancel);
          assert.strictEqual(termCancel.type, "turn.terminal");
          if (termCancel.type === "turn.terminal") {
            assert.strictEqual(termCancel.status, "interrupted");
          }
          assert.isTrue(hangAborted);
          assert.isTrue(cancelledToolRowSeen);
          const entriesAfterCancel = yield* historyStore.load(cancelScope);
          assert.isTrue(
            collectUnresolvedInterruptedToolCalls(entriesAfterCancel).some(
              (c) => c.name === "ec_ws_replace",
            ),
          );
          assert.isFalse(
            entriesAfterCancel.some((e) =>
              JSON.stringify(e.payload).includes("enc_edit_orphan_guard"),
            ),
          );
        }),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
            NodeServices.layer,
            NodeCrypto.layer,
            IdAllocator.layer,
            McpProviderSessions.layer,
            layerInMemoryOpenAIHistoryStore,
          ),
        ),
      ),
  );

  it.effect("suppresses command_output.delta callbacks once the session is closing or closed", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const instanceId = ProviderInstanceId.make("openai");
        const projectId = ProjectId.make("proj-cmd-close");
        const threadId = ThreadId.make("thread-cmd-close");
        const accounting = makeFakeAccountingService();
        const historyStore = yield* OpenAIHistoryStore;
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;

        let capturedOnOutput: ((chunk: string) => void) | undefined;
        const commandStarted = yield* Deferred.make<void>();
        const releaseCommand = yield* Deferred.make<void>();

        const commandHost = {
          run: (_input: OpenAICommandRunInput, onOutput?: (chunk: string) => void) =>
            Effect.gen(function* () {
              capturedOnOutput = onOutput;
              onOutput?.("before-close");
              yield* Deferred.succeed(commandStarted, undefined).pipe(Effect.ignore);
              yield* Deferred.await(releaseCommand);
              return {
                stdout: "before-close",
                stderr: "",
                exitCode: 0,
                timedOut: false,
                truncated: false,
                resolvedCwd: "/workspace",
              };
            }),
        };

        const providerHost: OpenAIProviderHostService = {
          ...makeFakeProviderHost(
            new Map([
              [threadId, makeThreadAuthority(threadId, projectId, { runtimeMode: "full-access" })],
            ]),
          ),
          createLongTimeoutMcpFetch: () => ({
            fetch: async (_input, init) => {
              if (init?.method === "DELETE") return new Response(null, { status: 204 });
              const payload = JSON.parse(String(init?.body ?? "{}")) as {
                id?: number;
                method?: string;
              };
              if (payload.method === "initialize") {
                return Response.json(
                  {
                    jsonrpc: "2.0",
                    id: payload.id,
                    result: { protocolVersion: OPENAI_MCP_PROTOCOL_VERSION, capabilities: {} },
                  },
                  { headers: { "mcp-session-id": "mcp-cmd-close" } },
                );
              }
              if (payload.method === "notifications/initialized") {
                return new Response(null, { status: 202 });
              }
              if (payload.method === "tools/list") {
                return Response.json({
                  jsonrpc: "2.0",
                  id: payload.id,
                  result: { tools: [] },
                });
              }
              return new Response(null, { status: 404 });
            },
            close: async () => undefined,
          }),
        };

        const sdkFetch: typeof globalThis.fetch = async (input) => {
          const url = String(input);
          if (url.endsWith("/models")) {
            return Response.json({
              object: "list",
              data: [{ id: "gpt-6.2-sol", created: 1_700 }],
            });
          }
          if (url.endsWith("/responses/input_tokens")) {
            return Response.json({ object: "response.input_tokens", input_tokens: 100 });
          }
          if (url.endsWith("/responses")) {
            return new Response(
              sseEvent({
                type: "response.completed",
                sequence_number: 1,
                response: {
                  id: "resp_cmd_close",
                  status: "completed",
                  output: [
                    {
                      id: "fc_cmd_close",
                      type: "function_call",
                      call_id: "call_cmd_close",
                      name: "run_command",
                      arguments: '{"command":"echo","args":["hi"]}',
                    },
                  ],
                  usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
                },
              }),
              { status: 200, headers: { "content-type": "text/event-stream" } },
            );
          }
          return new Response(null, { status: 404 });
        };

        yield* mcpSessions.set({
          environmentId: EnvironmentId.make("env-1"),
          threadId,
          providerSessionId: "ps-cmd-close",
          providerInstanceId: instanceId,
          endpoint: "http://127.0.0.1:43213/mcp",
          authorizationHeader: "Bearer cmd-close-secret-1234",
          browserToolsAvailable: false,
        });

        yield* seedLoopbackApiKey(instanceId, "sk-cmd-close-secret-1234567890");
        const driver = makeOpenAIDriver();
        const instance = yield* driver
          .create({
            instanceId,
            displayName: "OpenAI API",
            enabled: true,
            environment: [],
            config: driver.defaultConfig(),
          })
          .pipe(
            Effect.provideService(OpenAIAccounting, accounting.service),
            Effect.provideService(OpenAIHistoryStore, historyStore),
            Effect.provideService(OpenAIProviderHost, providerHost),
            Effect.provideService(OpenAICommandHost, commandHost),
            Effect.provideService(OpenAISdkTestTransport, { fetch: sdkFetch }),
          );
        const snap = yield* instance.snapshot.refresh;
        assert.strictEqual(snap.status, "ready");

        const sessionScope = yield* Scope.make();
        const session = yield* instance
          .orchestrationAdapter!.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("ps-cmd-close"),
            modelSelection: { instanceId, model: "gpt-6.2-sol" },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/workspace",
            },
          })
          .pipe(Effect.provideService(Scope.Scope, sessionScope));

        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection: { instanceId, model: "gpt-6.2-sol" },
          runtimePolicy: {
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: "/workspace",
          },
        });
        const events: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
        const sub = yield* Stream.runForEach(session.events, (event) =>
          Effect.gen(function* () {
            events.push(event);
            if (
              event.type === "runtime_request.updated" &&
              event.runtimeRequest.status === "pending"
            ) {
              yield* session.respondToRuntimeRequest({
                requestId: event.runtimeRequest.id,
                decision: "accept",
              });
            }
          }),
        ).pipe(Effect.forkScoped);

        yield* session.startTurn({
          appThread: makeAppThread(instanceId, threadId, projectId, {
            runtimeMode: "full-access",
          }),
          threadId,
          runId: RunId.make("run-cmd-close"),
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId: RunAttemptId.make("att-cmd-close"),
          rootNodeId: NodeId.make("node-cmd-close"),
          providerThread,
          message: {
            messageId: MessageId.make("msg-cmd-close"),
            text: "Run command",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
          modelSelection: { instanceId, model: "gpt-6.2-sol" },
          runtimePolicy: {
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: "/workspace",
          },
        });

        yield* Deferred.await(commandStarted);
        yield* Scope.close(sessionScope, Exit.void);
        // Late callback after session close must be ignored silently.
        capturedOnOutput?.("late-chunk-after-close");
        yield* Deferred.succeed(releaseCommand, undefined).pipe(Effect.ignore);
        yield* Fiber.join(sub);

        const deltas = events.filter((e) => e.type === "command_output.delta").map((e) => e.chunk);
        assert.include(deltas, "before-close");
        assert.notInclude(deltas, "late-chunk-after-close");
      }),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
          NodeServices.layer,
          NodeCrypto.layer,
          IdAllocator.layer,
          McpProviderSessions.layer,
          layerInMemoryOpenAIHistoryStore,
        ),
      ),
    ),
  );

  it.effect(
    "preserves exitCode, timeout status, labeled stderr/stdout, and bounded truncation marker on host clipping and timeout",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const instanceId = ProviderInstanceId.make("openai");
          const projectId = ProjectId.make("proj-cmd-clip");
          const threadId = ThreadId.make("thread-cmd-clip");
          const accounting = makeFakeAccountingService();
          const historyStore = yield* OpenAIHistoryStore;
          const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
          const recordedResponseBodies: Array<Record<string, unknown>> = [];
          let commandInvocation = 0;

          const commandHost = {
            run: (_input: OpenAICommandRunInput) =>
              Effect.sync(() => {
                commandInvocation += 1;
                if (commandInvocation === 1) {
                  return {
                    stdout: "h".repeat(31_990),
                    stderr: "",
                    exitCode: 0,
                    timedOut: false,
                    truncated: true,
                    resolvedCwd: "/workspace",
                  };
                }
                return {
                  stdout: "t".repeat(33_000),
                  stderr: "timed out diagnostic",
                  exitCode: null,
                  timedOut: true,
                  truncated: true,
                  resolvedCwd: "/workspace",
                };
              }),
          };

          const providerHost: OpenAIProviderHostService = {
            ...makeFakeProviderHost(
              new Map([
                [
                  threadId,
                  makeThreadAuthority(threadId, projectId, { runtimeMode: "full-access" }),
                ],
              ]),
            ),
            createLongTimeoutMcpFetch: () => ({
              fetch: async (_input, init) => {
                if (init?.method === "DELETE") return new Response(null, { status: 204 });
                const payload = JSON.parse(String(init?.body ?? "{}")) as {
                  id?: number;
                  method?: string;
                };
                if (payload.method === "initialize") {
                  return Response.json(
                    {
                      jsonrpc: "2.0",
                      id: payload.id,
                      result: { protocolVersion: OPENAI_MCP_PROTOCOL_VERSION, capabilities: {} },
                    },
                    { headers: { "mcp-session-id": "mcp-cmd-clip" } },
                  );
                }
                if (payload.method === "notifications/initialized") {
                  return new Response(null, { status: 202 });
                }
                if (payload.method === "tools/list") {
                  return Response.json({
                    jsonrpc: "2.0",
                    id: payload.id,
                    result: { tools: [] },
                  });
                }
                return new Response(null, { status: 404 });
              },
              close: async () => undefined,
            }),
          };

          let responsesCall = 0;
          const sdkFetch: typeof globalThis.fetch = async (input, init) => {
            const url = String(input);
            if (url.endsWith("/models")) {
              return Response.json({
                object: "list",
                data: [{ id: "gpt-6.2-sol", created: 1_700 }],
              });
            }
            if (url.endsWith("/responses/input_tokens")) {
              return Response.json({ object: "response.input_tokens", input_tokens: 100 });
            }
            if (url.endsWith("/responses")) {
              const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
              recordedResponseBodies.push(body);
              const idx = responsesCall++;
              if (idx === 0) {
                return new Response(
                  sseEvent({
                    type: "response.completed",
                    sequence_number: 1,
                    response: {
                      id: "resp_clip_0",
                      status: "completed",
                      output: [
                        {
                          id: "fc_clip_1",
                          type: "function_call",
                          call_id: "call_cmd_host_clip",
                          name: "run_command",
                          arguments: JSON.stringify({ command: "cargo", args: ["check"] }),
                        },
                      ],
                      usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
                    },
                  }),
                  { status: 200, headers: { "content-type": "text/event-stream" } },
                );
              }
              return new Response(
                sseEvent({
                  type: "response.completed",
                  sequence_number: 1,
                  response: {
                    id: "resp_clip_1",
                    status: "completed",
                    output: [
                      {
                        id: "fc_clip_2",
                        type: "function_call",
                        call_id: "call_cmd_timeout",
                        name: "run_command",
                        arguments: JSON.stringify({ command: "cargo", args: ["test"] }),
                      },
                    ],
                    usage: { input_tokens: 120, output_tokens: 20, total_tokens: 140 },
                  },
                }),
                { status: 200, headers: { "content-type": "text/event-stream" } },
              );
            }
            return new Response(null, { status: 404 });
          };

          yield* mcpSessions.set({
            environmentId: EnvironmentId.make("env-1"),
            threadId,
            providerSessionId: "ps-cmd-clip",
            providerInstanceId: instanceId,
            endpoint: "http://127.0.0.1:43214/mcp",
            authorizationHeader: "Bearer cmd-clip-secret-1234",
            browserToolsAvailable: false,
          });

          yield* seedLoopbackApiKey(instanceId, "sk-cmd-clip-secret-1234567890");
          const driver = makeOpenAIDriver();
          const instance = yield* driver
            .create({
              instanceId,
              displayName: "OpenAI API",
              enabled: true,
              environment: [],
              config: driver.defaultConfig(),
            })
            .pipe(
              Effect.provideService(OpenAIAccounting, accounting.service),
              Effect.provideService(OpenAIHistoryStore, historyStore),
              Effect.provideService(OpenAIProviderHost, providerHost),
              Effect.provideService(OpenAICommandHost, commandHost),
              Effect.provideService(OpenAISdkTestTransport, { fetch: sdkFetch }),
            );
          const snap = yield* instance.snapshot.refresh;
          assert.strictEqual(snap.status, "ready");

          const session = yield* instance.orchestrationAdapter!.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("ps-cmd-clip"),
            modelSelection: { instanceId, model: "gpt-6.2-sol" },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });
          const providerThread = yield* session.ensureThread({
            threadId,
            modelSelection: { instanceId, model: "gpt-6.2-sol" },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });

          const events: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
          const terminalDeferred = yield* Deferred.make<ProviderAdapter.ProviderAdapterV2Event>();
          const fiber = yield* Stream.runForEach(session.events, (event) =>
            Effect.gen(function* () {
              events.push(event);
              if (
                event.type === "runtime_request.updated" &&
                event.runtimeRequest.status === "pending"
              ) {
                yield* session.respondToRuntimeRequest({
                  requestId: event.runtimeRequest.id,
                  decision: "accept",
                });
              }
              if (event.type === "turn.terminal") {
                yield* Deferred.succeed(terminalDeferred, event).pipe(Effect.ignore);
              }
            }),
          ).pipe(Effect.forkScoped);

          yield* session.startTurn({
            appThread: makeAppThread(instanceId, threadId, projectId, {
              runtimeMode: "full-access",
            }),
            threadId,
            runId: RunId.make("run-cmd-clip"),
            runOrdinal: 1,
            providerTurnOrdinal: 1,
            attemptId: RunAttemptId.make("att-cmd-clip"),
            rootNodeId: NodeId.make("node-cmd-clip"),
            providerThread,
            message: {
              messageId: MessageId.make("msg-cmd-clip"),
              text: "Run commands",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
            modelSelection: { instanceId, model: "gpt-6.2-sol" },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });

          const terminal = yield* Deferred.await(terminalDeferred);
          yield* Fiber.interrupt(fiber);

          // Host-clipped first command fits within 32,000 chars including marker in continuation request.
          assert.strictEqual(recordedResponseBodies.length, 2);
          const secondInput = (recordedResponseBodies[1]?.input ?? []) as Array<
            Record<string, unknown>
          >;
          const hostClipOutput = secondInput.find(
            (item) => item.type === "function_call_output" && item.call_id === "call_cmd_host_clip",
          );
          assert.isDefined(hostClipOutput);
          const hostClipText = hostClipOutput!.output as string;
          assert.isAtMost(hostClipText.length, 32_000);
          assert.isTrue(hostClipText.startsWith("exitCode=0\n[stdout]\n"));
          assert.isTrue(hostClipText.endsWith("\n[output truncated]"));

          // Timed-out second command still aborts turn and retains status, timeout, stderr, stdout, and marker.
          assert.strictEqual(terminal.type, "turn.terminal");
          if (terminal.type === "turn.terminal") {
            assert.strictEqual(terminal.status, "failed");
          }
          const failedTimeoutItem = events.find(
            (e) =>
              e.type === "turn_item.updated" &&
              e.turnItem.type === "command_execution" &&
              e.turnItem.status === "failed",
          );
          assert.isDefined(failedTimeoutItem);
          if (
            failedTimeoutItem?.type === "turn_item.updated" &&
            failedTimeoutItem.turnItem.type === "command_execution"
          ) {
            const timeoutPrefix =
              'Command "cargo" timed out while running; side effects are unknown and it was not retried automatically.\n';
            const detail = failedTimeoutItem.turnItem.output ?? "";
            assert.isTrue(detail.startsWith(timeoutPrefix));
            const combinedPayload = detail.slice(timeoutPrefix.length);
            assert.isAtMost(combinedPayload.length, 32_000);
            assert.isTrue(
              combinedPayload.startsWith(
                "exitCode=null\n[timed out]\n[stderr]\ntimed out diagnostic\n[stdout]\n",
              ),
            );
            assert.isTrue(combinedPayload.endsWith("\n[output truncated]"));
          }
        }),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
            NodeServices.layer,
            NodeCrypto.layer,
            IdAllocator.layer,
            McpProviderSessions.layer,
            layerInMemoryOpenAIHistoryStore,
          ),
        ),
      ),
  );

  it.effect(
    "preserves exact replay order across cold selected/whole/nested forks using real target runs 1 and 2, reload, rollback, fail-closed missing-turn rollback, and shared-workspace unresolved effect protection",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const instanceId = ProviderInstanceId.make("openai");
          const projectId = ProjectId.make("proj-fork-order");
          const sourceThreadId = ThreadId.make("thread-fork-order-src");
          const selectedForkThreadId = ThreadId.make("thread-fork-order-sel");
          const nestedForkThreadId = ThreadId.make("thread-fork-order-nested");
          const wholeForkThreadId = ThreadId.make("thread-fork-order-whole");
          const isolatedForkThreadId = ThreadId.make("thread-fork-order-iso");
          const unrelatedThreadId = ThreadId.make("thread-fork-order-unrelated");

          const accounting = makeFakeAccountingService();
          const historyStore = yield* OpenAIHistoryStore;
          const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
          const secretMcpToken = "Bearer mcp-fork-order-secret-9999";

          const providerHost: OpenAIProviderHostService = {
            ...makeFakeProviderHost(
              new Map([
                [
                  sourceThreadId,
                  makeThreadAuthority(sourceThreadId, projectId, {
                    runtimeMode: "full-access",
                    workspaceRoot: "/workspace/shared",
                    worktreePath: null,
                  }),
                ],
                [
                  selectedForkThreadId,
                  makeThreadAuthority(selectedForkThreadId, projectId, {
                    runtimeMode: "full-access",
                    workspaceRoot: "/workspace/shared",
                    worktreePath: null,
                  }),
                ],
                [
                  nestedForkThreadId,
                  makeThreadAuthority(nestedForkThreadId, projectId, {
                    runtimeMode: "full-access",
                    workspaceRoot: "/workspace/shared",
                    worktreePath: null,
                  }),
                ],
                [
                  wholeForkThreadId,
                  makeThreadAuthority(wholeForkThreadId, projectId, {
                    runtimeMode: "full-access",
                    workspaceRoot: "/workspace/shared",
                    worktreePath: null,
                  }),
                ],
                [
                  isolatedForkThreadId,
                  makeThreadAuthority(isolatedForkThreadId, projectId, {
                    runtimeMode: "full-access",
                    workspaceRoot: "/workspace/shared",
                    worktreePath: "/workspace/shared/.wt/isolated-1",
                    isIsolatedWorkspace: true,
                  }),
                ],
                [
                  unrelatedThreadId,
                  makeThreadAuthority(unrelatedThreadId, projectId, {
                    runtimeMode: "full-access",
                    workspaceRoot: "/workspace/shared",
                    worktreePath: null,
                  }),
                ],
              ]),
            ),
            createLongTimeoutMcpFetch: () => ({
              fetch: async (_input, init) => {
                const payload = JSON.parse(String(init?.body ?? "{}")) as {
                  id?: number;
                  method?: string;
                };
                if (payload.method === "initialize") {
                  return Response.json(
                    { jsonrpc: "2.0", id: payload.id, result: { protocolVersion: "2025-06-18" } },
                    { headers: { "mcp-session-id": "mcp-fork-order-sess" } },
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
                          name: "ec_ws_replace",
                          description: "Replace in file",
                          inputSchema: { type: "object", properties: { path: { type: "string" } } },
                        },
                      ],
                    },
                  });
                }
                return Response.json({
                  jsonrpc: "2.0",
                  id: payload.id,
                  result: { content: [{ type: "text", text: "ok" }] },
                });
              },
              close: async () => undefined,
            }),
          };

          const recordedRequests: Array<{
            readonly instructions: string;
            readonly texts: ReadonlyArray<string>;
          }> = [];
          let replyCounter = 0;

          const sdkFetch: typeof globalThis.fetch = async (input, init) => {
            const url = String(input);
            if (url.endsWith("/models")) {
              return Response.json({
                object: "list",
                data: [{ id: "gpt-6.2-sol", created: 1_700 }],
              });
            }
            if (url.endsWith("/responses/input_tokens")) {
              return Response.json({ object: "response.input_tokens", input_tokens: 40 });
            }
            if (url.endsWith("/responses")) {
              const body = JSON.parse(String(init?.body ?? "{}")) as {
                instructions?: string;
                input?: ReadonlyArray<{ content?: ReadonlyArray<{ text?: string }> }>;
              };
              recordedRequests.push({
                instructions: body.instructions ?? "",
                texts: (body.input ?? []).map((item) => item.content?.[0]?.text ?? ""),
              });
              replyCounter += 1;
              return new Response(
                sseEvent({
                  type: "response.completed",
                  sequence_number: 1,
                  response: {
                    id: `resp_fo_${replyCounter}`,
                    status: "completed",
                    output: [
                      {
                        id: `msg_fo_${replyCounter}`,
                        type: "message",
                        role: "assistant",
                        status: "completed",
                        content: [
                          { type: "output_text", text: `ack-${replyCounter}`, annotations: [] },
                        ],
                      },
                    ],
                    usage: { input_tokens: 40, output_tokens: 10, total_tokens: 50 },
                  },
                }),
                { status: 200, headers: { "content-type": "text/event-stream" } },
              );
            }
            return new Response(null, { status: 404 });
          };

          yield* seedLoopbackApiKey(instanceId, "sk-fork-order-secret-1234567890");
          const driver = makeOpenAIDriver();
          const createInstance = () =>
            driver
              .create({
                instanceId,
                displayName: "OpenAI API",
                enabled: true,
                environment: [],
                config: driver.defaultConfig(),
              })
              .pipe(
                Effect.provideService(OpenAIAccounting, accounting.service),
                Effect.provideService(OpenAIHistoryStore, historyStore),
                Effect.provideService(OpenAIProviderHost, providerHost),
                Effect.provideService(OpenAISdkTestTransport, { fetch: sdkFetch }),
              );

          const instance = yield* createInstance();
          assert.strictEqual((yield* instance.snapshot.refresh).status, "ready");
          const adapter = instance.orchestrationAdapter!;

          const openSession = (tid: ThreadId, psId: string) =>
            adapter.openSession({
              threadId: tid,
              providerSessionId: ProviderSessionId.make(psId),
              modelSelection: { instanceId, model: "gpt-6.2-sol" },
              runtimePolicy: {
                runtimeMode: "full-access",
                interactionMode: "default",
                cwd: "/workspace/shared",
              },
            });

          const runTurn = (
            session: ProviderAdapter.ProviderAdapterV2SessionRuntime,
            pThread: Effect.Success<ReturnType<typeof session.ensureThread>>,
            opts: {
              readonly tid: ThreadId;
              readonly runOrdinal: number;
              readonly providerTurnOrdinal: number;
              readonly attemptId: string;
              readonly text: string;
            },
          ) =>
            Effect.gen(function* () {
              const turnIdRef = yield* Deferred.make<ProviderTurnId>();
              const termDef = yield* Deferred.make<ProviderAdapter.ProviderAdapterV2Event>();
              const sub = yield* Stream.runForEach(session.events, (event) =>
                Effect.gen(function* () {
                  if (event.type === "provider_turn.updated") {
                    yield* Deferred.succeed(turnIdRef, event.providerTurn.id).pipe(Effect.ignore);
                  }
                  if (event.type === "turn.terminal") {
                    yield* Deferred.succeed(termDef, event).pipe(Effect.ignore);
                  }
                }),
              ).pipe(Effect.forkScoped);
              yield* session.startTurn({
                appThread: makeAppThread(instanceId, opts.tid, projectId, {
                  runtimeMode: "full-access",
                }),
                threadId: opts.tid,
                runId: RunId.make(`run-${opts.attemptId}`),
                runOrdinal: opts.runOrdinal,
                providerTurnOrdinal: opts.providerTurnOrdinal,
                attemptId: RunAttemptId.make(opts.attemptId),
                rootNodeId: NodeId.make(`node-${opts.attemptId}`),
                providerThread: pThread,
                message: {
                  messageId: MessageId.make(`msg-${opts.attemptId}`),
                  text: opts.text,
                  attachments: [],
                  createdBy: "user",
                  creationSource: "web",
                },
                modelSelection: { instanceId, model: "gpt-6.2-sol" },
                runtimePolicy: {
                  runtimeMode: "full-access",
                  interactionMode: "default",
                  cwd: "/workspace/shared",
                },
              });
              const term = yield* Deferred.await(termDef);
              yield* Fiber.interrupt(sub);
              assert.strictEqual(term.type, "turn.terminal");
              if (term.type === "turn.terminal") assert.strictEqual(term.status, "completed");
              return yield* Deferred.await(turnIdRef);
            });

          // Seed source thread: handoff (run 0), selected turn (run 5), same-run retry (run 5), later turn (run 6), plus unrelated thread.
          const srcSession = yield* openSession(sourceThreadId, "ps-fo-src");
          const srcThread = yield* srcSession.ensureThread({
            threadId: sourceThreadId,
            modelSelection: { instanceId, model: "gpt-6.2-sol" },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/workspace/shared",
            },
          });
          yield* srcSession.injectHistory!({
            providerThread: srcThread,
            context: "handoff",
            messages: [],
          });
          const selectedTurnId = yield* runTurn(srcSession, srcThread, {
            tid: sourceThreadId,
            runOrdinal: 5,
            providerTurnOrdinal: 1,
            attemptId: "att-fo-sel",
            text: "selected",
          });
          // Seed an unresolved interrupted call belonging to selectedTurnId (within cutoff)
          const srcScope = {
            providerThreadId: srcThread.id,
            providerInstanceId: instanceId,
            projectId,
            threadId: sourceThreadId,
            targetKey: "org=|project=",
          };
          const srcBeforeRetry = yield* historyStore.load(srcScope);
          yield* historyStore.append({
            scope: srcScope,
            entries: [
              {
                providerTurnId: selectedTurnId,
                runOrdinal: 5,
                itemIndex: srcBeforeRetry.reduce((m, e) => Math.max(m, e.itemIndex), -1) + 1,
                itemKind: "function_call",
                callId: "call_inherited_unknown",
                status: "interrupted",
                payload: {
                  type: "function_call",
                  call_id: "call_inherited_unknown",
                  name: "ec_ws_replace",
                  arguments: '{"new":"b","old":"a","path":"src/shared.ts"}',
                },
                createdAtMs: 1_700_000_000_001,
              },
            ],
          });
          yield* runTurn(srcSession, srcThread, {
            tid: sourceThreadId,
            runOrdinal: 5,
            providerTurnOrdinal: 2,
            attemptId: "att-fo-retry",
            text: "same-run-retry",
          });
          const laterTurnId = yield* runTurn(srcSession, srcThread, {
            tid: sourceThreadId,
            runOrdinal: 6,
            providerTurnOrdinal: 3,
            attemptId: "att-fo-later",
            text: "later-turn",
          });
          const srcAfterLater = yield* historyStore.load(srcScope);
          yield* historyStore.append({
            scope: srcScope,
            entries: [
              {
                providerTurnId: laterTurnId,
                runOrdinal: 6,
                itemIndex: srcAfterLater.reduce((m, e) => Math.max(m, e.itemIndex), -1) + 1,
                itemKind: "function_call",
                callId: "call_later_outside_cutoff",
                status: "interrupted",
                payload: {
                  type: "function_call",
                  call_id: "call_later_outside_cutoff",
                  name: "run_command",
                  arguments: '{"command":"npm test"}',
                },
                createdAtMs: 1_700_000_000_002,
              },
            ],
          });

          const unrelatedSession = yield* openSession(unrelatedThreadId, "ps-fo-unrel");
          const unrelatedThread = yield* unrelatedSession.ensureThread({
            threadId: unrelatedThreadId,
            modelSelection: { instanceId, model: "gpt-6.2-sol" },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/workspace/shared",
            },
          });
          yield* runTurn(unrelatedSession, unrelatedThread, {
            tid: unrelatedThreadId,
            runOrdinal: 1,
            providerTurnOrdinal: 1,
            attemptId: "att-fo-unrel",
            text: "unrelated-turn",
          });

          const srcSnapshotBeforeForks = yield* historyStore.load(srcScope);
          const accountingCallsBeforeForks = accounting.calls.length;
          const spendBeforeForks = yield* accounting.service.snapshot({
            scope: "application",
          });

          // 1) Cold selected-turn fork on shared workspace (zero accounting calls during fork).
          const coldSession = yield* openSession(sourceThreadId, "ps-fo-cold");
          const selectedForkThread = yield* coldSession.forkThread({
            sourceProviderThread: srcThread,
            providerTurnId: selectedTurnId,
            targetThreadId: selectedForkThreadId,
          });
          assert.strictEqual(accounting.calls.length, accountingCallsBeforeForks);
          const spendAfterFork = yield* accounting.service.snapshot({
            scope: "application",
          });
          assert.strictEqual(
            spendAfterFork.settledSpendMicroUsd,
            spendBeforeForks.settledSpendMicroUsd,
          );

          // 2) Continue selected fork with REAL target run 1 then run 2 (as Orchestrator assigns).
          yield* mcpSessions.set({
            environmentId: EnvironmentId.make("env-1"),
            threadId: selectedForkThreadId,
            providerSessionId: "ps-fo-sel-run",
            providerInstanceId: instanceId,
            endpoint: "http://127.0.0.1:43218/mcp",
            authorizationHeader: secretMcpToken,
            browserToolsAvailable: false,
          });
          const selForkSession = yield* openSession(selectedForkThreadId, "ps-fo-sel-run");
          const ownTurn1Id = yield* runTurn(selForkSession, selectedForkThread, {
            tid: selectedForkThreadId,
            runOrdinal: 1,
            providerTurnOrdinal: 1,
            attemptId: "att-fo-own1",
            text: "own1",
          });
          // Shared-workspace fork preserved call_inherited_unknown and excluded call_later_outside_cutoff.
          const own1Req = recordedRequests.at(-1)!;
          assert.include(own1Req.instructions, "call_inherited_unknown");
          assert.notInclude(own1Req.instructions, "call_later_outside_cutoff");
          assert.deepStrictEqual(own1Req.texts, ["handoff", "selected", "ack-1", "own1"]);

          yield* runTurn(selForkSession, selectedForkThread, {
            tid: selectedForkThreadId,
            runOrdinal: 2,
            providerTurnOrdinal: 2,
            attemptId: "att-fo-own2",
            text: "own2",
          });
          const own2Req = recordedRequests.at(-1)!;
          assert.deepStrictEqual(own2Req.texts, [
            "handoff",
            "selected",
            "ack-1",
            "own1",
            "ack-5",
            "own2",
          ]);

          // 3) Reload via fresh instance + rollback target to own run 1; unknown turn fails closed first.
          const reloadedInstance = yield* createInstance();
          assert.strictEqual((yield* reloadedInstance.snapshot.refresh).status, "ready");
          const reloadedSession = yield* reloadedInstance.orchestrationAdapter!.openSession({
            threadId: selectedForkThreadId,
            providerSessionId: ProviderSessionId.make("ps-fo-reloaded"),
            modelSelection: { instanceId, model: "gpt-6.2-sol" },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/workspace/shared",
            },
          });
          const missingRbErr = yield* Effect.flip(
            reloadedSession.rollbackThread({
              providerThread: selectedForkThread,
              providerThreadTurns: [],
              target: {
                type: "provider_turn",
                checkpointId: CheckpointId.make("cp-fo-missing"),
                appRunOrdinal: 1,
                providerTurn: {
                  id: ProviderTurnId.make("pturn-fo-nonexistent"),
                  providerThreadId: selectedForkThread.id,
                  nodeId: NodeId.make("node-missing"),
                  runAttemptId: RunAttemptId.make("att-missing"),
                  nativeTurnRef: null,
                  ordinal: 1 as never,
                  status: "completed",
                  startedAt: DateTime.makeUnsafe("2026-12-15T00:00:00.000Z"),
                  completedAt: DateTime.makeUnsafe("2026-12-15T00:00:01.000Z"),
                },
              },
            }),
          );
          assert.strictEqual(missingRbErr._tag, "ProviderAdapterRollbackThreadError");

          // Valid rollback to ownTurn1 keeps [handoff, selected, ack-1, own1, ack-5] and drops own2.
          yield* reloadedSession.rollbackThread({
            providerThread: selectedForkThread,
            providerThreadTurns: [
              {
                id: ownTurn1Id,
                providerThreadId: selectedForkThread.id,
                nodeId: NodeId.make("node-att-fo-own1"),
                runAttemptId: RunAttemptId.make("att-fo-own1"),
                nativeTurnRef: null,
                ordinal: 1 as never,
                status: "completed",
                startedAt: DateTime.makeUnsafe("2026-12-15T00:00:00.000Z"),
                completedAt: DateTime.makeUnsafe("2026-12-15T00:00:01.000Z"),
              },
            ],
            target: {
              type: "provider_turn",
              checkpointId: CheckpointId.make("cp-fo-own1"),
              appRunOrdinal: 1,
              providerTurn: {
                id: ownTurn1Id,
                providerThreadId: selectedForkThread.id,
                nodeId: NodeId.make("node-att-fo-own1"),
                runAttemptId: RunAttemptId.make("att-fo-own1"),
                nativeTurnRef: null,
                ordinal: 1 as never,
                status: "completed",
                startedAt: DateTime.makeUnsafe("2026-12-15T00:00:00.000Z"),
                completedAt: DateTime.makeUnsafe("2026-12-15T00:00:01.000Z"),
              },
            },
          });
          yield* runTurn(reloadedSession, selectedForkThread, {
            tid: selectedForkThreadId,
            runOrdinal: 2,
            providerTurnOrdinal: 2,
            attemptId: "att-fo-own2-replaced",
            text: "own2-replaced",
          });
          const afterRbReq = recordedRequests.at(-1)!;
          assert.deepStrictEqual(afterRbReq.texts, [
            "handoff",
            "selected",
            "ack-1",
            "own1",
            "ack-5",
            "own2-replaced",
          ]);

          // 4) Nested fork from selectedForkThread rebases cleanly for its own run 1.
          const nestedForkThread = yield* reloadedSession.forkThread({
            sourceProviderThread: selectedForkThread,
            providerTurnId: ownTurn1Id,
            targetThreadId: nestedForkThreadId,
          });
          const nestedSession = yield* openSession(nestedForkThreadId, "ps-fo-nested");
          yield* runTurn(nestedSession, nestedForkThread, {
            tid: nestedForkThreadId,
            runOrdinal: 1,
            providerTurnOrdinal: 1,
            attemptId: "att-fo-nested1",
            text: "nested1",
          });
          assert.deepStrictEqual(recordedRequests.at(-1)!.texts, [
            "handoff",
            "selected",
            "ack-1",
            "own1",
            "ack-5",
            "nested1",
          ]);

          // 5) Whole fork + real target runs 1 and 2 preserve exact source order including retry & later turn.
          const wholeForkThread = yield* coldSession.forkThread({
            sourceProviderThread: srcThread,
            targetThreadId: wholeForkThreadId,
          });
          const wholeSession = yield* openSession(wholeForkThreadId, "ps-fo-whole");
          yield* runTurn(wholeSession, wholeForkThread, {
            tid: wholeForkThreadId,
            runOrdinal: 1,
            providerTurnOrdinal: 1,
            attemptId: "att-fo-whole-own1",
            text: "whole-own1",
          });
          yield* runTurn(wholeSession, wholeForkThread, {
            tid: wholeForkThreadId,
            runOrdinal: 2,
            providerTurnOrdinal: 2,
            attemptId: "att-fo-whole-own2",
            text: "whole-own2",
          });
          assert.deepStrictEqual(recordedRequests.at(-1)!.texts, [
            "handoff",
            "selected",
            "ack-1",
            "same-run-retry",
            "ack-2",
            "later-turn",
            "ack-3",
            "whole-own1",
            "ack-9",
            "whole-own2",
          ]);

          // 6) Isolated-worktree fork does NOT inherit shared-workspace unresolved interrupted calls.
          const isoForkThread = yield* coldSession.forkThread({
            sourceProviderThread: srcThread,
            providerTurnId: selectedTurnId,
            targetThreadId: isolatedForkThreadId,
          });
          const isoSession = yield* openSession(isolatedForkThreadId, "ps-fo-iso");
          yield* runTurn(isoSession, isoForkThread, {
            tid: isolatedForkThreadId,
            runOrdinal: 1,
            providerTurnOrdinal: 1,
            attemptId: "att-fo-iso1",
            text: "iso1",
          });
          assert.notInclude(recordedRequests.at(-1)!.instructions, "call_inherited_unknown");

          // Original source and unrelated thread remain completely untouched.
          assert.deepStrictEqual(yield* historyStore.load(srcScope), srcSnapshotBeforeForks);
          const unrelatedScope = {
            providerThreadId: unrelatedThread.id,
            providerInstanceId: instanceId,
            projectId,
            threadId: unrelatedThreadId,
            targetKey: "org=|project=",
          };
          assert.strictEqual((yield* historyStore.load(unrelatedScope)).length, 2);
        }),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
            NodeServices.layer,
            NodeCrypto.layer,
            IdAllocator.layer,
            McpProviderSessions.layer,
            layerInMemoryOpenAIHistoryStore,
          ),
        ),
      ),
  );

  it.effect(
    "reconciles unknown tool outcomes only by exact canonical action identity, preserving different-arg, long-prefix, duplicate-id, secret, declined, failed, and ordinary-turn unresolved calls across restart",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const instanceId = ProviderInstanceId.make("openai");
          const projectId = ProjectId.make("proj-reconcile-exact");
          const threadId = ThreadId.make("thread-reconcile-exact");
          const accounting = makeFakeAccountingService();
          const historyStore = yield* OpenAIHistoryStore;
          const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
          const secretMcpToken = "Bearer mcp-reconcile-exact-secret-8888";
          const shared260Prefix = "x".repeat(260);
          const fileAArgs = JSON.stringify({
            path: "src/fileA.ts",
            old: `${shared260Prefix}-A-old`,
            new: `${shared260Prefix}-A-new`,
          });
          const fileAReorderedArgs = JSON.stringify({
            new: `${shared260Prefix}-A-new`,
            path: "src/fileA.ts",
            old: `${shared260Prefix}-A-old`,
          });
          const fileBArgs = JSON.stringify({
            path: "src/fileB.ts",
            old: `${shared260Prefix}-B-old`,
            new: `${shared260Prefix}-B-new`,
          });
          const fileALongPrefixDiffArgs = JSON.stringify({
            path: "src/fileA.ts",
            old: `${shared260Prefix}-A-old`,
            new: `${shared260Prefix}-A-DIFFERENT`,
          });
          const fileCArgs = JSON.stringify({
            path: "src/fileC.ts",
            old: "c1",
            new: "c2",
          });
          const dupArgs = JSON.stringify({
            path: "src/dup.ts",
            old: "d1",
            new: "d2",
          });
          const secretArgs = JSON.stringify({
            path: "src/secret.ts",
            old: "token=sk-secretvalue1234567890",
            new: "token=rotated",
          });

          let failNextTool = false;
          const providerHost: OpenAIProviderHostService = {
            ...makeFakeProviderHost(
              new Map([
                [
                  threadId,
                  makeThreadAuthority(threadId, projectId, { runtimeMode: "full-access" }),
                ],
              ]),
            ),
            createLongTimeoutMcpFetch: () => ({
              fetch: async (_input, init) => {
                const payload = JSON.parse(String(init?.body ?? "{}")) as {
                  id?: number;
                  method?: string;
                };
                if (payload.method === "initialize") {
                  return Response.json(
                    { jsonrpc: "2.0", id: payload.id, result: { protocolVersion: "2025-06-18" } },
                    { headers: { "mcp-session-id": "mcp-reconcile-sess" } },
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
                          name: "ec_ws_replace",
                          description: "Replace in file",
                          inputSchema: {
                            type: "object",
                            properties: {
                              path: { type: "string" },
                              old: { type: "string" },
                              new: { type: "string" },
                            },
                          },
                        },
                      ],
                    },
                  });
                }
                if (payload.method === "tools/call") {
                  if (failNextTool) {
                    failNextTool = false;
                    return Response.json({
                      jsonrpc: "2.0",
                      id: payload.id,
                      result: {
                        isError: true,
                        content: [{ type: "text", text: "replace failed" }],
                      },
                    });
                  }
                  return Response.json({
                    jsonrpc: "2.0",
                    id: payload.id,
                    result: { content: [{ type: "text", text: "replaced ok" }] },
                  });
                }
                return new Response(null, { status: 404 });
              },
              close: async () => undefined,
            }),
          };

          let queuedToolArgs: string | null = null;
          let stepInTurn = 0;
          const recordedInstructions: Array<string> = [];
          const sdkFetch: typeof globalThis.fetch = async (input, init) => {
            const url = String(input);
            if (url.endsWith("/models")) {
              return Response.json({
                object: "list",
                data: [{ id: "gpt-6.2-sol", created: 1_700 }],
              });
            }
            if (url.endsWith("/responses/input_tokens")) {
              return Response.json({ object: "response.input_tokens", input_tokens: 50 });
            }
            if (url.endsWith("/responses")) {
              const body = JSON.parse(String(init?.body ?? "{}")) as { instructions?: string };
              recordedInstructions.push(body.instructions ?? "");
              const currentStep = stepInTurn++;
              if (currentStep === 0 && queuedToolArgs !== null) {
                const argsToCall = queuedToolArgs;
                return new Response(
                  sseEvent({
                    type: "response.completed",
                    sequence_number: 1,
                    response: {
                      id: `resp_rec_tool_${recordedInstructions.length}`,
                      status: "completed",
                      output: [
                        {
                          id: `fc_rec_${recordedInstructions.length}`,
                          type: "function_call",
                          call_id: `call_new_${recordedInstructions.length}`,
                          name: "ec_ws_replace",
                          arguments: argsToCall,
                        },
                      ],
                      usage: { input_tokens: 50, output_tokens: 15, total_tokens: 65 },
                    },
                  }),
                  { status: 200, headers: { "content-type": "text/event-stream" } },
                );
              }
              return new Response(
                sseEvent({
                  type: "response.completed",
                  sequence_number: 1,
                  response: {
                    id: `resp_rec_done_${recordedInstructions.length}`,
                    status: "completed",
                    output: [
                      {
                        id: `msg_rec_done_${recordedInstructions.length}`,
                        type: "message",
                        role: "assistant",
                        status: "completed",
                        content: [{ type: "output_text", text: "done", annotations: [] }],
                      },
                    ],
                    usage: { input_tokens: 50, output_tokens: 10, total_tokens: 60 },
                  },
                }),
                { status: 200, headers: { "content-type": "text/event-stream" } },
              );
            }
            return new Response(null, { status: 404 });
          };

          yield* seedLoopbackApiKey(instanceId, "sk-reconcile-exact-key-1234567890");
          const driver = makeOpenAIDriver();
          const createInstance = () =>
            driver
              .create({
                instanceId,
                displayName: "OpenAI API",
                enabled: true,
                environment: [],
                config: driver.defaultConfig(),
              })
              .pipe(
                Effect.provideService(OpenAIAccounting, accounting.service),
                Effect.provideService(OpenAIHistoryStore, historyStore),
                Effect.provideService(OpenAIProviderHost, providerHost),
                Effect.provideService(OpenAISdkTestTransport, { fetch: sdkFetch }),
              );

          const instance1 = yield* createInstance();
          assert.strictEqual((yield* instance1.snapshot.refresh).status, "ready");
          const session1 = yield* instance1.orchestrationAdapter!.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("ps-rec-1"),
            modelSelection: { instanceId, model: "gpt-6.2-sol" },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });
          const providerThread = yield* session1.ensureThread({
            threadId,
            modelSelection: { instanceId, model: "gpt-6.2-sol" },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });
          const scope = {
            providerThreadId: providerThread.id,
            providerInstanceId: instanceId,
            projectId,
            threadId,
            targetKey: "org=|project=",
          };

          // Seed unresolved interrupted calls: fileA, fileC, two identical duplicate-id calls, and a secret-redacted call.
          yield* historyStore.append({
            scope,
            entries: [
              {
                providerTurnId: ProviderTurnId.make("pturn-seed"),
                runOrdinal: 1,
                itemIndex: 0,
                itemKind: "function_call",
                callId: "call_edit_A",
                status: "interrupted",
                payload: {
                  type: "function_call",
                  call_id: "call_edit_A",
                  name: "ec_ws_replace",
                  arguments: fileAArgs,
                },
                createdAtMs: 1,
              },
              {
                providerTurnId: ProviderTurnId.make("pturn-seed"),
                runOrdinal: 1,
                itemIndex: 1,
                itemKind: "function_call",
                callId: "call_edit_C",
                status: "interrupted",
                payload: {
                  type: "function_call",
                  call_id: "call_edit_C",
                  name: "ec_ws_replace",
                  arguments: fileCArgs,
                },
                createdAtMs: 2,
              },
              {
                providerTurnId: ProviderTurnId.make("pturn-seed"),
                runOrdinal: 1,
                itemIndex: 2,
                itemKind: "function_call",
                callId: "call_dup_1",
                status: "interrupted",
                payload: {
                  type: "function_call",
                  call_id: "call_dup_1",
                  name: "ec_ws_replace",
                  arguments: dupArgs,
                },
                createdAtMs: 3,
              },
              {
                providerTurnId: ProviderTurnId.make("pturn-seed"),
                runOrdinal: 1,
                itemIndex: 3,
                itemKind: "function_call",
                callId: "call_dup_2",
                status: "interrupted",
                payload: {
                  type: "function_call",
                  call_id: "call_dup_2",
                  name: "ec_ws_replace",
                  arguments: dupArgs,
                },
                createdAtMs: 4,
              },
              {
                providerTurnId: ProviderTurnId.make("pturn-seed"),
                runOrdinal: 1,
                itemIndex: 4,
                itemKind: "function_call",
                callId: "call_secret_1",
                status: "interrupted",
                payload: {
                  type: "function_call",
                  call_id: "call_secret_1",
                  name: "ec_ws_replace",
                  arguments:
                    '{"new":"token=rotated","old":"token=[REDACTED_API_KEY]","path":"src/secret.ts"}',
                },
                createdAtMs: 5,
              },
            ],
          });

          const runReconcileTurn = (
            session: ProviderAdapter.ProviderAdapterV2SessionRuntime,
            psId: string,
            runOrd: number,
            toolArgs: string | null,
            decision: ProviderApprovalDecision = "accept",
          ) =>
            Effect.gen(function* () {
              yield* mcpSessions.set({
                environmentId: EnvironmentId.make("env-1"),
                threadId,
                providerSessionId: psId,
                providerInstanceId: instanceId,
                endpoint: "http://127.0.0.1:43217/mcp",
                authorizationHeader: secretMcpToken,
                browserToolsAvailable: false,
              });
              queuedToolArgs = toolArgs;
              stepInTurn = 0;
              let approvals = 0;
              const termDef = yield* Deferred.make<ProviderAdapter.ProviderAdapterV2Event>();
              const sub = yield* Stream.runForEach(session.events, (event) =>
                Effect.gen(function* () {
                  if (
                    event.type === "runtime_request.updated" &&
                    event.runtimeRequest.status === "pending"
                  ) {
                    approvals += 1;
                    yield* session.respondToRuntimeRequest({
                      requestId: event.runtimeRequest.id,
                      decision,
                    });
                  }
                  if (event.type === "turn.terminal") {
                    yield* Deferred.succeed(termDef, event).pipe(Effect.ignore);
                  }
                }),
              ).pipe(Effect.forkScoped);
              yield* session.startTurn({
                appThread: makeAppThread(instanceId, threadId, projectId, {
                  runtimeMode: "full-access",
                }),
                threadId,
                runId: RunId.make(`run-rec-${runOrd}`),
                runOrdinal: runOrd,
                providerTurnOrdinal: runOrd,
                attemptId: RunAttemptId.make(`att-rec-${runOrd}`),
                rootNodeId: NodeId.make(`node-rec-${runOrd}`),
                providerThread,
                message: {
                  messageId: MessageId.make(`msg-rec-${runOrd}`),
                  text: `turn-${runOrd}`,
                  attachments: [],
                  createdBy: "user",
                  creationSource: "web",
                },
                modelSelection: { instanceId, model: "gpt-6.2-sol" },
                runtimePolicy: {
                  runtimeMode: "full-access",
                  interactionMode: "default",
                  cwd: "/workspace",
                },
              });
              yield* Deferred.await(termDef);
              yield* Fiber.interrupt(sub);
              return approvals;
            });

          const getUnresolvedIds = () =>
            historyStore
              .load(scope)
              .pipe(
                Effect.map((entries) =>
                  collectUnresolvedInterruptedToolCalls(entries).map((c) => c.callId),
                ),
              );

          // 1) Approve edit to DIFFERENT file B (same tool) in full-access:
          // Conservative gating requires approval, and MUST NOT clear call_edit_A (or any other).
          const approvalsB = yield* runReconcileTurn(session1, "ps-rec-1", 2, fileBArgs, "accept");
          assert.strictEqual(approvalsB, 1);
          assert.deepStrictEqual(yield* getUnresolvedIds(), [
            "call_edit_A",
            "call_edit_C",
            "call_dup_1",
            "call_dup_2",
            "call_secret_1",
          ]);

          // 2) Cold restart: file A MUST remain unknown, appear in RECOVERY NOTICE, and require fresh consent.
          const instance2 = yield* createInstance();
          assert.strictEqual((yield* instance2.snapshot.refresh).status, "ready");
          const session2 = yield* instance2.orchestrationAdapter!.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("ps-rec-2"),
            modelSelection: { instanceId, model: "gpt-6.2-sol" },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });

          // 3) Same >240 char preview prefix but different suffix past char 240: MUST NOT clear call_edit_A.
          const approvalsPrefix = yield* runReconcileTurn(
            session2,
            "ps-rec-2",
            3,
            fileALongPrefixDiffArgs,
            "accept",
          );
          assert.strictEqual(approvalsPrefix, 1);
          assert.include(recordedInstructions.at(-2) ?? "", "call_edit_A");
          assert.include(yield* getUnresolvedIds(), "call_edit_A");

          // 4) Decline / cancel / failed tool / ordinary text turn MUST NOT clear call_edit_A.
          assert.strictEqual(
            yield* runReconcileTurn(session2, "ps-rec-2", 4, fileAArgs, "decline"),
            1,
          );
          assert.include(yield* getUnresolvedIds(), "call_edit_A");

          assert.strictEqual(
            yield* runReconcileTurn(session2, "ps-rec-2", 5, fileAArgs, "cancel"),
            1,
          );
          assert.include(yield* getUnresolvedIds(), "call_edit_A");

          failNextTool = true;
          assert.strictEqual(
            yield* runReconcileTurn(session2, "ps-rec-2", 6, fileAArgs, "accept"),
            1,
          );
          assert.include(yield* getUnresolvedIds(), "call_edit_A");

          assert.strictEqual(yield* runReconcileTurn(session2, "ps-rec-2", 7, null, "accept"), 0);
          assert.include(yield* getUnresolvedIds(), "call_edit_A");

          // 5) Ambiguous duplicate IDs (call_dup_1 & call_dup_2 share exact canonical args):
          // Conservative reconciliation clears NEITHER.
          assert.strictEqual(
            yield* runReconcileTurn(session2, "ps-rec-2", 8, dupArgs, "accept"),
            1,
          );
          assert.include(yield* getUnresolvedIds(), "call_dup_1");
          assert.include(yield* getUnresolvedIds(), "call_dup_2");

          // 6) Secret-bearing call: never matches redacted preview, clears NOTHING, never persists secret.
          assert.strictEqual(
            yield* runReconcileTurn(session2, "ps-rec-2", 9, secretArgs, "accept"),
            1,
          );
          assert.include(yield* getUnresolvedIds(), "call_secret_1");

          // 7) Exact canonical match for call_edit_A (even with reordered JSON keys) clears ONLY call_edit_A!
          assert.strictEqual(
            yield* runReconcileTurn(session2, "ps-rec-2", 10, fileAReorderedArgs, "accept"),
            1,
          );
          assert.deepStrictEqual(yield* getUnresolvedIds(), [
            "call_edit_C",
            "call_dup_1",
            "call_dup_2",
            "call_secret_1",
          ]);
        }),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
            NodeServices.layer,
            NodeCrypto.layer,
            IdAllocator.layer,
            McpProviderSessions.layer,
            layerInMemoryOpenAIHistoryStore,
          ),
        ),
      ),
  );

  it.live(
    "fails closed with a nonretryable typed history error when settlePendingCall returns false, while preserving normal paired settlement",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const instanceId = ProviderInstanceId.make("openai-settle-false");
          const projectId = ProjectId.make("proj-settle-false");
          const threadId = ThreadId.make("thr-settle-false");
          const accounting = makeFakeAccountingService();
          const backingHistory = yield* OpenAIHistoryStore;
          const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
          const mcpToken = "Bearer ec_mcp_settle_false_token_1234567890";

          let dropFirstSettlement = true;
          let settleCalls = 0;
          let clearInterruptedCallsCount = 0;
          const historyStore: OpenAIHistoryStoreService = {
            load: (scope) => backingHistory.load(scope),
            append: (input) => backingHistory.append(input),
            settlePendingCall: (input) =>
              Effect.gen(function* () {
                settleCalls += 1;
                if (dropFirstSettlement) {
                  dropFirstSettlement = false;
                  return false;
                }
                return yield* backingHistory.settlePendingCall(input);
              }),
            clearInterruptedCalls: (input) =>
              Effect.gen(function* () {
                clearInterruptedCallsCount += 1;
                return yield* backingHistory.clearInterruptedCalls(input);
              }),
            rollback: (input) => backingHistory.rollback(input),
            fork: (input) => backingHistory.fork(input),
            clear: (scope) => backingHistory.clear(scope),
          };

          const executedTools: Array<string> = [];
          const providerHost: OpenAIProviderHostService = {
            ...makeFakeProviderHost(
              new Map([
                [
                  threadId,
                  makeThreadAuthority(threadId, projectId, {
                    runtimeMode: "approval-required",
                  }),
                ],
              ]),
            ),
            createLongTimeoutMcpFetch: () => ({
              fetch: async (_input, init) => {
                const payload = JSON.parse(String(init?.body ?? "{}")) as {
                  id?: number;
                  method?: string;
                  params?: { name?: string };
                };
                if (payload.method === "initialize") {
                  return Response.json(
                    {
                      jsonrpc: "2.0",
                      id: payload.id,
                      result: { protocolVersion: OPENAI_MCP_PROTOCOL_VERSION, capabilities: {} },
                    },
                    { headers: { "mcp-session-id": "mcp-settle-false" } },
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
                          name: "ec_ws_replace",
                          description: "Replace text in a workspace file.",
                          inputSchema: {
                            type: "object",
                            properties: {
                              path: { type: "string" },
                              old: { type: "string" },
                              new: { type: "string" },
                            },
                            required: ["path", "old", "new"],
                          },
                        },
                        {
                          name: "ec_ws_read",
                          description: "Read a workspace file.",
                          inputSchema: {
                            type: "object",
                            properties: { path: { type: "string" } },
                            required: ["path"],
                          },
                        },
                      ],
                    },
                  });
                }
                if (payload.method === "tools/call") {
                  const toolName = payload.params?.name ?? "unknown";
                  executedTools.push(toolName);
                  return Response.json({
                    jsonrpc: "2.0",
                    id: payload.id,
                    result: { content: [{ type: "text", text: `${toolName}:ok` }] },
                  });
                }
                return new Response(null, { status: 404 });
              },
              close: async () => undefined,
            }),
          };

          let inputTokenCountCalls = 0;
          let responseCalls = 0;
          let stepInTurn = 0;
          const editArgs = '{"new":"after","old":"before","path":"src/target.ts"}';
          const readArgs = '{"path":"src/target.ts"}';
          const sdkFetch: typeof globalThis.fetch = async (input) => {
            const url = String(input);
            if (url.endsWith("/models")) {
              return Response.json({
                object: "list",
                data: [{ id: "gpt-6.2-sol", created: 1_700 }],
              });
            }
            if (url.endsWith("/responses/input_tokens")) {
              inputTokenCountCalls += 1;
              return Response.json({ object: "response.input_tokens", input_tokens: 40 });
            }
            if (url.endsWith("/responses")) {
              responseCalls += 1;
              const currentStep = stepInTurn++;
              if (currentStep === 0) {
                return new Response(
                  sseEvent({
                    type: "response.completed",
                    sequence_number: 1,
                    response: {
                      id: `resp_settle_${responseCalls}`,
                      status: "completed",
                      output: [
                        {
                          id: `fc_eff_${responseCalls}`,
                          type: "function_call",
                          call_id: `call_eff_${responseCalls}`,
                          name: "ec_ws_replace",
                          arguments: editArgs,
                        },
                        {
                          id: `fc_next_${responseCalls}`,
                          type: "function_call",
                          call_id: `call_next_${responseCalls}`,
                          name: "ec_ws_read",
                          arguments: readArgs,
                        },
                      ],
                      usage: { input_tokens: 40, output_tokens: 15, total_tokens: 55 },
                    },
                  }),
                  { status: 200, headers: { "content-type": "text/event-stream" } },
                );
              }
              return new Response(
                sseEvent({
                  type: "response.completed",
                  sequence_number: 1,
                  response: {
                    id: `resp_settle_done_${responseCalls}`,
                    status: "completed",
                    output: [
                      {
                        id: `msg_settle_done_${responseCalls}`,
                        type: "message",
                        role: "assistant",
                        status: "completed",
                        content: [{ type: "output_text", text: "settled ok", annotations: [] }],
                      },
                    ],
                    usage: { input_tokens: 50, output_tokens: 10, total_tokens: 60 },
                  },
                }),
                { status: 200, headers: { "content-type": "text/event-stream" } },
              );
            }
            return new Response(null, { status: 404 });
          };

          yield* seedLoopbackApiKey(instanceId, "sk-settle-false-test-key-1234567890");
          const driver = makeOpenAIDriver({
            makeAdapter: (ctx) => makeOpenAIAdapterV2(ctx, { historyStore }),
          });
          const instance = yield* driver
            .create({
              instanceId,
              displayName: "OpenAI API",
              enabled: true,
              environment: [],
              config: driver.defaultConfig(),
            })
            .pipe(
              Effect.provideService(OpenAIAccounting, accounting.service),
              Effect.provideService(OpenAIProviderHost, providerHost),
              Effect.provideService(OpenAISdkTestTransport, { fetch: sdkFetch }),
            );
          assert.strictEqual((yield* instance.snapshot.refresh).status, "ready");

          const session = yield* instance.orchestrationAdapter!.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("ps-settle-false"),
            modelSelection: { instanceId, model: "gpt-6.2-sol" },
            runtimePolicy: {
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });
          const providerThread = yield* session.ensureThread({
            threadId,
            modelSelection: { instanceId, model: "gpt-6.2-sol" },
            runtimePolicy: {
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: "/workspace",
            },
          });
          const scope = {
            providerThreadId: providerThread.id,
            providerInstanceId: instanceId,
            projectId,
            threadId,
            targetKey: "org=|project=",
          };

          // Seed a matching unresolved interrupted call so reconciliation would attempt to clear it
          // if the missing settlement acknowledgement did not fail closed immediately.
          yield* backingHistory.append({
            scope,
            entries: [
              {
                providerTurnId: ProviderTurnId.make("pturn-seed-settle"),
                runOrdinal: 1,
                itemIndex: 0,
                itemKind: "function_call",
                callId: "call_prior_unresolved",
                status: "interrupted",
                payload: {
                  type: "function_call",
                  call_id: "call_prior_unresolved",
                  name: "ec_ws_replace",
                  arguments: editArgs,
                },
                createdAtMs: 1,
              },
            ],
          });

          yield* mcpSessions.set({
            environmentId: EnvironmentId.make("env-1"),
            threadId,
            providerSessionId: "ps-settle-false",
            providerInstanceId: instanceId,
            endpoint: "http://127.0.0.1:43219/mcp",
            authorizationHeader: mcpToken,
            browserToolsAvailable: false,
          });

          const runTurn = (runOrd: number) =>
            Effect.gen(function* () {
              stepInTurn = 0;
              const terminals: Array<
                Extract<ProviderAdapter.ProviderAdapterV2Event, { readonly type: "turn.terminal" }>
              > = [];
              const termDef = yield* Deferred.make<void>();
              const sub = yield* Stream.runForEach(session.events, (event) =>
                Effect.gen(function* () {
                  if (
                    event.type === "runtime_request.updated" &&
                    event.runtimeRequest.status === "pending"
                  ) {
                    yield* session.respondToRuntimeRequest({
                      requestId: event.runtimeRequest.id,
                      decision: "accept",
                    });
                  }
                  if (event.type === "turn.terminal") {
                    terminals.push(event);
                    yield* Deferred.succeed(termDef, undefined).pipe(Effect.ignore);
                  }
                }),
              ).pipe(Effect.forkScoped);

              yield* session.startTurn({
                appThread: makeAppThread(instanceId, threadId, projectId, {
                  runtimeMode: "approval-required",
                }),
                threadId,
                runId: RunId.make(`run-settle-${runOrd}`),
                runOrdinal: runOrd,
                providerTurnOrdinal: runOrd,
                attemptId: RunAttemptId.make(`att-settle-${runOrd}`),
                rootNodeId: NodeId.make(`node-settle-${runOrd}`),
                providerThread,
                message: {
                  messageId: MessageId.make(`msg-settle-${runOrd}`),
                  text: `edit-${runOrd}`,
                  attachments: [],
                  createdBy: "user",
                  creationSource: "web",
                },
                modelSelection: { instanceId, model: "gpt-6.2-sol" },
                runtimePolicy: {
                  runtimeMode: "approval-required",
                  interactionMode: "default",
                  cwd: "/workspace",
                },
              });

              yield* Deferred.await(termDef);
              yield* Fiber.interrupt(sub);
              return terminals;
            });

          // 1) First turn: settlePendingCall returns false -> must fail immediately with zero
          // further tools, zero further count/generation calls, no reconciliation, one terminal.
          const failedTerminals = yield* runTurn(2);
          assert.strictEqual(failedTerminals.length, 1);
          const failedTerminal = failedTerminals[0]!;
          assert.strictEqual(failedTerminal.status, "failed");
          assert.isDefined(failedTerminal.failure);
          assert.strictEqual(failedTerminal.failure!.class, "provider_error");
          assert.strictEqual(failedTerminal.failure!.code, "history_settlePendingCall");
          assert.isFalse(failedTerminal.failure!.retryable);
          assert.deepStrictEqual(executedTools, ["ec_ws_replace"]);
          assert.strictEqual(settleCalls, 1);
          assert.strictEqual(inputTokenCountCalls, 1);
          assert.strictEqual(responseCalls, 1);
          assert.strictEqual(clearInterruptedCallsCount, 0);

          const entriesAfterFailure = yield* backingHistory.load(scope);
          const unresolvedAfterFailure = collectUnresolvedInterruptedToolCalls(entriesAfterFailure);
          assert.include(
            unresolvedAfterFailure.map((entry) => entry.callId),
            "call_prior_unresolved",
          );
          assert.include(
            unresolvedAfterFailure.map((entry) => entry.callId),
            "call_eff_1",
          );
          assert.isUndefined(
            entriesAfterFailure.find(
              (entry) => entry.itemKind === "function_call_output" && entry.callId === "call_eff_1",
            ),
          );

          // 2) Second turn with normal paired settlement (settlePendingCall delegates -> true):
          // both tools run, continuation completes, and call + output are committed.
          const completedTerminals = yield* runTurn(3);
          assert.strictEqual(completedTerminals.length, 1);
          assert.strictEqual(completedTerminals[0]!.status, "completed");
          assert.deepStrictEqual(executedTools, ["ec_ws_replace", "ec_ws_replace", "ec_ws_read"]);
          assert.strictEqual(settleCalls, 2);
          assert.strictEqual(inputTokenCountCalls, 3);
          assert.strictEqual(responseCalls, 3);

          const entriesAfterSuccess = yield* backingHistory.load(scope);
          assert.isDefined(
            entriesAfterSuccess.find(
              (entry) =>
                entry.status === "committed" &&
                entry.itemKind === "function_call" &&
                entry.callId === "call_eff_2",
            ),
          );
          assert.isDefined(
            entriesAfterSuccess.find(
              (entry) =>
                entry.status === "committed" &&
                entry.itemKind === "function_call_output" &&
                entry.callId === "call_eff_2",
            ),
          );
          assert.isDefined(
            entriesAfterSuccess.find(
              (entry) =>
                entry.status === "committed" &&
                entry.itemKind === "function_call_output" &&
                entry.callId === "call_next_2",
            ),
          );
        }),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
            NodeServices.layer,
            NodeCrypto.layer,
            IdAllocator.layer,
            McpProviderSessions.layer,
            layerInMemoryOpenAIHistoryStore,
          ),
        ),
      ),
  );
});
