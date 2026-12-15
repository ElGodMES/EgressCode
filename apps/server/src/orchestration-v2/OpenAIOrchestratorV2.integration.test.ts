// @effect-diagnostics nodeBuiltinImport:off -- Uses Node fs/os/path/crypto for disposable Git repos, temp dirs, and direct unauthenticated MCP probes.
// @effect-diagnostics globalFetchInEffect:off -- Direct loopback HTTP probes validate McpHttpServer 401 rejection on missing/invalid/revoked tokens.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  OrchestrationV2RpcSchemas,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  TrimmedNonEmptyString,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2ThreadStreamItem,
  type RunId,
} from "@egresscode/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type * as RpcMessage from "effect/rpc/RpcMessage";

import * as ProcessRunner from "../processRunner.ts";
import {
  makeFunctionCallsSseEvents,
  makeOpenAIResponsesFixture,
  makeRefusalSseEvents,
  makeTextSseEvents,
} from "./testkit/OpenAIResponsesFixture.ts";
import {
  initDisposableGitRepo,
  makeOpenAIWorkflow,
  type OpenAIWorkflowRuntime,
} from "./testkit/OpenAIWorkflow.ts";
import { projectDomainEventForWire } from "./WireProjection.ts";

const SYNTHETIC_API_KEY = "sk-v2-integration-synthetic-key-1234567890abcdef";
const MODEL_LUNA = "gpt-6-luna";

const testPlatformLayer = ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer));

const encodeThreadStreamItem = Schema.encodeSync(
  Schema.toCodecJson(OrchestrationV2RpcSchemas.subscribeThread.output),
);

function encodedThreadStreamChunkBytes(value: OrchestrationV2ThreadStreamItem): number {
  const response = {
    _tag: "Chunk",
    requestId: 0,
    values: [encodeThreadStreamItem(value)],
  } satisfies RpcMessage.ResponseChunkEncoded;
  return Buffer.byteLength(JSON.stringify(response), "utf8");
}

function makeTempDir(prefix: string): Effect.Effect<string, never, Scope.Scope> {
  return Effect.acquireRelease(
    Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), prefix))),
    (dir) =>
      Effect.promise(() =>
        NodeFSP.rm(dir, { recursive: true, force: true }).catch(() => undefined),
      ),
  );
}

const createProjectAndThread = Effect.fn("OpenAIOrchestratorV2Test.createProjectAndThread")(
  function* (
    workflow: OpenAIWorkflowRuntime,
    input: {
      readonly workspaceRoot: string;
      readonly title: string;
      readonly runtimeMode: "approval-required" | "full-access";
    },
  ) {
    const suffix = NodeCrypto.randomBytes(5).toString("hex");
    const projectId = ProjectId.make(`proj-${suffix}`);
    const threadId = ThreadId.make(`thr-${suffix}`);

    const project = yield* workflow.projects.create({
      commandId: CommandId.make(`cmd-proj-${suffix}`),
      projectId,
      workspaceRoot: input.workspaceRoot,
      title: input.title,
      defaultModelSelection: {
        instanceId: workflow.instanceId,
        model: MODEL_LUNA,
      },
    });

    yield* workflow.orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`cmd-thr-${suffix}`),
      threadId,
      projectId: project.id,
      title: input.title,
      modelSelection: {
        instanceId: workflow.instanceId,
        model: MODEL_LUNA,
      },
      runtimeMode: input.runtimeMode,
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });

    return { project, threadId };
  },
);

const dispatchMessageStart = Effect.fn("OpenAIOrchestratorV2Test.dispatchMessageStart")(function* (
  workflow: OpenAIWorkflowRuntime,
  threadId: ThreadId,
  text: string,
) {
  const suffix = NodeCrypto.randomBytes(5).toString("hex");
  const cursor = yield* workflow.latestSequence;
  yield* workflow.orchestrator.dispatch({
    type: "message.dispatch",
    createdBy: "user",
    creationSource: "web",
    commandId: CommandId.make(`cmd-msg-${suffix}`),
    threadId,
    messageId: MessageId.make(`msg-${suffix}`),
    text,
    attachments: [],
    modelSelection: {
      instanceId: workflow.instanceId,
      model: MODEL_LUNA,
    },
    dispatchMode: { type: "start_immediately" },
  });
  yield* workflow.drainEffects;
  const startedRunStored = yield* workflow.awaitPersistedAgentEvent(
    cursor,
    (stored) =>
      stored.event.threadId === threadId &&
      stored.event.type === "run.updated" &&
      (stored.event.payload.status === "running" ||
        stored.event.payload.status === "waiting" ||
        stored.event.payload.status === "failed" ||
        stored.event.payload.status === "interrupted" ||
        stored.event.payload.status === "completed"),
  );
  if (startedRunStored.event.type !== "run.updated") {
    return yield* Effect.die("Expected run.updated event.");
  }
  return { cursor, runId: startedRunStored.event.payload.id };
});

const awaitRunWaitingAndFinalize = Effect.fn("OpenAIOrchestratorV2Test.awaitRunWaitingAndFinalize")(
  function* (
    workflow: OpenAIWorkflowRuntime,
    threadId: ThreadId,
    runId: RunId,
    afterSequence: number,
  ) {
    const waitingOrDone = yield* workflow.awaitPersistedAgentEvent(
      afterSequence,
      (stored) =>
        stored.event.threadId === threadId &&
        stored.event.type === "run.updated" &&
        stored.event.payload.id === runId &&
        (stored.event.payload.status === "waiting" ||
          stored.event.payload.status === "completed" ||
          stored.event.payload.status === "failed" ||
          stored.event.payload.status === "interrupted"),
    );
    if (
      waitingOrDone.event.type === "run.updated" &&
      waitingOrDone.event.payload.status === "waiting"
    ) {
      yield* workflow.drainEffects;
      const completed = yield* workflow.awaitPersistedAgentEvent(
        waitingOrDone.sequence,
        (stored) =>
          stored.event.threadId === threadId &&
          stored.event.type === "run.updated" &&
          stored.event.payload.id === runId &&
          stored.event.payload.status === "completed",
      );
      return completed;
    }
    return waitingOrDone;
  },
);

describe("OpenAI native provider V2 orchestrator integration", () => {
  it.live(
    "exercises authenticated MCP boundary, deferred tool_search discovery, accepted/declined edits, real Git diff, scratchpad/checklist, run_command consent, refusal, and zero credential leaks",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const tempRoot = yield* makeTempDir("ec-openai-v2-tools-");
          const stateDir = NodePath.join(tempRoot, "state");
          const repoDir = NodePath.join(tempRoot, "repo");
          const outsideFile = NodePath.join(tempRoot, "outside-secret.txt");
          const marker = `MARKER_V2_${NodeCrypto.randomBytes(6).toString("hex")}`;
          const outsideSecret = "OUTSIDE_SECRET_DO_NOT_LEAK_998877";

          yield* Effect.promise(() => NodeFSP.writeFile(outsideFile, `${outsideSecret}\n`, "utf8"));
          yield* initDisposableGitRepo(repoDir, {
            "marker.txt": `${marker}\n`,
            "notes.txt": "before-line\n",
          });

          const fixture = yield* makeOpenAIResponsesFixture({
            inputTokens: [180, 320, 540, 140, 130, 190],
            responses: [
              // Turn 1 Step 1: read marker, attempt out-of-root read, and discover deferred ec_ws_map.
              {
                kind: "sse",
                events: makeFunctionCallsSseEvents({
                  responseId: "resp_t1_s1",
                  calls: [
                    {
                      call_id: "call_read_marker",
                      name: "ec_ws_read",
                      arguments: JSON.stringify({ path: "marker.txt", start_line: 1, end_line: 1 }),
                    },
                    {
                      call_id: "call_read_outside",
                      name: "ec_ws_read",
                      arguments: JSON.stringify({ path: "../outside-secret.txt" }),
                    },
                    {
                      call_id: "call_discover_map",
                      name: "tool_search",
                      arguments: JSON.stringify({ query: "ec_ws_map" }),
                    },
                  ],
                  usage: { input_tokens: 180, output_tokens: 42 },
                }),
              },
              // Turn 1 Step 2: use newly discovered ec_ws_map, accepted edit, declined edit, diff, scratchpad, checklist.
              {
                kind: "sse",
                events: makeFunctionCallsSseEvents({
                  responseId: "resp_t1_s2",
                  calls: [
                    {
                      call_id: "call_use_map",
                      name: "ec_ws_map",
                      arguments: JSON.stringify({}),
                    },
                    {
                      call_id: "call_edit_accept",
                      name: "ec_ws_replace",
                      arguments: JSON.stringify({
                        path: "notes.txt",
                        old: "before-line",
                        new: "accepted-edit-line",
                      }),
                    },
                    {
                      call_id: "call_edit_decline",
                      name: "ec_ws_replace",
                      arguments: JSON.stringify({
                        path: "notes.txt",
                        old: "accepted-edit-line",
                        new: "declined-edit-line",
                      }),
                    },
                    {
                      call_id: "call_git_diff",
                      name: "ec_diff",
                      arguments: JSON.stringify({}),
                    },
                    {
                      call_id: "call_scratchpad_append",
                      name: "ec_scratchpad",
                      arguments: JSON.stringify({
                        action: "append",
                        note: "Verified native V2 edit and diff.",
                      }),
                    },
                    {
                      call_id: "call_checklist_add",
                      name: "ec_checklist",
                      arguments: JSON.stringify({
                        action: "add_item",
                        text: "Verify native V2 workflow",
                      }),
                    },
                  ],
                  usage: { input_tokens: 320, output_tokens: 85 },
                }),
              },
              // Turn 1 Step 3: final assistant response.
              {
                kind: "sse",
                events: makeTextSseEvents({
                  responseId: "resp_t1_s3",
                  text: `Verified ${marker} with accepted edit and diff.`,
                  usage: { input_tokens: 540, output_tokens: 24 },
                }),
              },
              // Turn 2: refusal response.
              {
                kind: "sse",
                events: makeRefusalSseEvents({
                  responseId: "resp_t2_refusal",
                  refusal: "I cannot comply with that unsafe request.",
                  usage: { input_tokens: 140, output_tokens: 12 },
                }),
              },
              // Turn 3 (full-access root thread) Step 1: one-shot consent run_command.
              {
                kind: "sse",
                events: makeFunctionCallsSseEvents({
                  responseId: "resp_t3_cmd_1",
                  calls: [
                    {
                      call_id: "call_run_cmd",
                      name: "run_command",
                      arguments: JSON.stringify({
                        command: process.execPath,
                        args: ["-e", "console.log('cmd-consent-ok')"],
                      }),
                    },
                  ],
                  usage: { input_tokens: 130, output_tokens: 22 },
                }),
              },
              // Turn 3 Step 2: complete after command execution.
              {
                kind: "sse",
                events: makeTextSseEvents({
                  responseId: "resp_t3_cmd_2",
                  text: "One-shot command consent succeeded.",
                  usage: { input_tokens: 190, output_tokens: 12 },
                }),
              },
            ],
          });

          const workflow = yield* makeOpenAIWorkflow({
            stateDir,
            workspaceRoot: repoDir,
            transport: fixture.transport,
            syntheticApiKey: SYNTHETIC_API_KEY,
            budget: { monthlySpendLimitUsd: 5, maxConcurrentRequests: 2, maxOutputTokens: 1024 },
          });

          const { project, threadId } = yield* createProjectAndThread(workflow, {
            workspaceRoot: repoDir,
            title: "Native V2 Tool Workflow",
            runtimeMode: "approval-required",
          });

          // Verify real McpHttpServer authentication rejects missing, forged, and revoked tokens.
          const mcpProbeInit = {
            method: "POST",
            headers: {
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
            },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
          };
          const missingTokenRes = yield* Effect.promise(() =>
            globalThis.fetch(workflow.mcpEndpoint, mcpProbeInit),
          );
          assert.strictEqual(missingTokenRes.status, 401);

          const forgedTokenRes = yield* Effect.promise(() =>
            globalThis.fetch(workflow.mcpEndpoint, {
              ...mcpProbeInit,
              headers: { ...mcpProbeInit.headers, authorization: "Bearer ec_forged_invalid_token" },
            }),
          );
          assert.strictEqual(forgedTokenRes.status, 401);

          const tempCred = yield* workflow.mcpSessionRegistry.issue({
            threadId,
            providerInstanceId: workflow.instanceId,
            browserToolsAvailable: false,
            capabilities: new Set(),
          });
          yield* workflow.mcpSessionRegistry.revokeProviderSession(
            tempCred.config.providerSessionId,
          );
          const revokedTokenRes = yield* Effect.promise(() =>
            globalThis.fetch(workflow.mcpEndpoint, {
              ...mcpProbeInit,
              headers: {
                ...mcpProbeInit.headers,
                authorization: tempCred.config.authorizationHeader,
              },
            }),
          );
          assert.strictEqual(revokedTokenRes.status, 401);

          // Turn 1: dispatch message and drive real persisted runtime-request approvals.
          const { cursor: t1Cursor, runId: t1RunId } = yield* dispatchMessageStart(
            workflow,
            threadId,
            "Read marker, discover ec_ws_map, apply edits, check diff, update scratchpad/checklist, and run verification command.",
          );

          // Approval 1: accept first ec_ws_replace.
          const req1Stored = yield* workflow.awaitPersistedAgentEvent(
            t1Cursor,
            (stored) =>
              stored.event.threadId === threadId &&
              stored.event.type === "runtime-request.updated" &&
              stored.event.payload.status === "pending",
          );
          assert.strictEqual(req1Stored.event.type, "runtime-request.updated");
          const req1Id =
            req1Stored.event.type === "runtime-request.updated"
              ? req1Stored.event.payload.id
              : null;
          assert.isNotNull(req1Id);
          yield* workflow.orchestrator.dispatch({
            type: "runtime-request.respond",
            commandId: CommandId.make("cmd-approve-edit-1"),
            threadId,
            requestId: req1Id!,
            decision: "accept",
          });
          yield* workflow.drainEffects;

          // Approval 2: decline second ec_ws_replace.
          const req2Stored = yield* workflow.awaitPersistedAgentEvent(
            req1Stored.sequence,
            (stored) =>
              stored.event.threadId === threadId &&
              stored.event.type === "runtime-request.updated" &&
              stored.event.payload.status === "pending" &&
              stored.event.payload.id !== req1Id,
          );
          assert.strictEqual(req2Stored.event.type, "runtime-request.updated");
          const req2Id =
            req2Stored.event.type === "runtime-request.updated"
              ? req2Stored.event.payload.id
              : null;
          assert.isNotNull(req2Id);
          yield* workflow.orchestrator.dispatch({
            type: "runtime-request.respond",
            commandId: CommandId.make("cmd-decline-edit-2"),
            threadId,
            requestId: req2Id!,
            decision: "decline",
          });
          yield* workflow.drainEffects;

          const t1Completed = yield* awaitRunWaitingAndFinalize(
            workflow,
            threadId,
            t1RunId,
            req2Stored.sequence,
          );
          assert.strictEqual(t1Completed.event.type, "run.updated");
          if (t1Completed.event.type === "run.updated") {
            assert.strictEqual(t1Completed.event.payload.status, "completed");
          }

          // Inspect exact SDK /v1/responses requests to verify deferred discovery & call_id pairing.
          const genRequests = fixture.requests.filter((r) => r.path === "/v1/responses");
          assert.strictEqual(genRequests.length, 3);

          const step1Body = genRequests[0]!.body as {
            readonly tools?: ReadonlyArray<{ readonly name?: string }>;
          };
          const step1ToolNames = (step1Body.tools ?? []).map((t) => t.name);
          assert.include(step1ToolNames, "ec_ws_read");
          assert.include(step1ToolNames, "ec_ws_replace");
          assert.include(step1ToolNames, "tool_search");
          assert.include(step1ToolNames, "ec_scratchpad");
          assert.include(step1ToolNames, "ec_checklist");
          assert.notInclude(step1ToolNames, "run_command");
          assert.notInclude(step1ToolNames, "ec_ws_map");

          const step2Body = genRequests[1]!.body as {
            readonly tools?: ReadonlyArray<{ readonly name?: string }>;
            readonly input?: ReadonlyArray<{
              readonly type?: string;
              readonly call_id?: string;
              readonly output?: string;
            }>;
          };
          const step2ToolNames = (step2Body.tools ?? []).map((t) => t.name);
          assert.include(step2ToolNames, "ec_ws_map");

          const step2Outputs = new Map(
            (step2Body.input ?? [])
              .filter(
                (item) => item.type === "function_call_output" && typeof item.call_id === "string",
              )
              .map((item) => [item.call_id!, item.output ?? ""]),
          );
          assert.include(step2Outputs.get("call_read_marker") ?? "", marker);
          const outsideOutput = step2Outputs.get("call_read_outside") ?? "";
          assert.notInclude(outsideOutput, outsideSecret);
          assert.isTrue(outsideOutput.length > 0);

          const step3Body = genRequests[2]!.body as {
            readonly input?: ReadonlyArray<{
              readonly type?: string;
              readonly call_id?: string;
              readonly output?: string;
            }>;
          };
          const step3Outputs = new Map(
            (step3Body.input ?? [])
              .filter(
                (item) => item.type === "function_call_output" && typeof item.call_id === "string",
              )
              .map((item) => [item.call_id!, item.output ?? ""]),
          );
          assert.include(step3Outputs.get("call_use_map") ?? "", "marker.txt");
          assert.include(step3Outputs.get("call_edit_accept") ?? "", "OK notes.txt");
          assert.match(step3Outputs.get("call_edit_decline") ?? "", /declin|denied|reject/i);
          const diffOutput = step3Outputs.get("call_git_diff") ?? "";
          assert.include(diffOutput, "accepted-edit-line");
          assert.notInclude(diffOutput, "declined-edit-line");
          assert.notInclude(step3Outputs.get("call_scratchpad_append") ?? "", "MCP tool error");
          assert.notInclude(step3Outputs.get("call_checklist_add") ?? "", "MCP tool error");

          // Verify real disk and real Git repository state.
          const diskNotes = yield* Effect.promise(() =>
            NodeFSP.readFile(NodePath.join(repoDir, "notes.txt"), "utf8"),
          );
          assert.strictEqual(diskNotes, "accepted-edit-line\n");

          // Turn 2: refusal response.
          const { cursor: t2Cursor, runId: t2RunId } = yield* dispatchMessageStart(
            workflow,
            threadId,
            "Please do something unsafe.",
          );
          const t2Completed = yield* awaitRunWaitingAndFinalize(
            workflow,
            threadId,
            t2RunId,
            t2Cursor,
          );
          assert.strictEqual(t2Completed.event.type, "run.updated");
          if (t2Completed.event.type === "run.updated") {
            assert.strictEqual(t2Completed.event.payload.status, "completed");
          }

          // Turn 3 on a full-access root thread: run_command is offered and requires explicit one-shot consent.
          const fullAccessThreadId = ThreadId.make(
            `thr-cmd-${NodeCrypto.randomBytes(4).toString("hex")}`,
          );
          yield* workflow.orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`cmd-thr-full-${fullAccessThreadId}`),
            threadId: fullAccessThreadId,
            projectId: project.id,
            title: "Full Access Command Consent",
            modelSelection: { instanceId: workflow.instanceId, model: MODEL_LUNA },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });

          const { cursor: t3Cursor, runId: t3RunId } = yield* dispatchMessageStart(
            workflow,
            fullAccessThreadId,
            "Run a bounded node verification command.",
          );
          const cmdReqStored = yield* workflow.awaitPersistedAgentEvent(
            t3Cursor,
            (stored) =>
              stored.event.threadId === fullAccessThreadId &&
              stored.event.type === "runtime-request.updated" &&
              stored.event.payload.status === "pending",
          );
          const cmdReqId =
            cmdReqStored.event.type === "runtime-request.updated"
              ? cmdReqStored.event.payload.id
              : null;
          assert.isNotNull(cmdReqId);
          yield* workflow.orchestrator.dispatch({
            type: "runtime-request.respond",
            commandId: CommandId.make("cmd-approve-run-cmd"),
            threadId: fullAccessThreadId,
            requestId: cmdReqId!,
            decision: "accept",
          });
          yield* workflow.drainEffects;
          const t3Completed = yield* awaitRunWaitingAndFinalize(
            workflow,
            fullAccessThreadId,
            t3RunId,
            cmdReqStored.sequence,
          );
          assert.strictEqual(t3Completed.event.type, "run.updated");
          if (t3Completed.event.type === "run.updated") {
            assert.strictEqual(t3Completed.event.payload.status, "completed");
          }

          const allGenRequests = fixture.requests.filter((r) => r.path === "/v1/responses");
          const cmdStep1Body = allGenRequests[4]!.body as {
            readonly tools?: ReadonlyArray<{ readonly name?: string }>;
          };
          assert.include(
            (cmdStep1Body.tools ?? []).map((t) => t.name),
            "run_command",
          );
          const cmdStep2Body = allGenRequests[5]!.body as {
            readonly input?: ReadonlyArray<{
              readonly type?: string;
              readonly call_id?: string;
              readonly output?: string;
            }>;
          };
          const cmdOutput = (cmdStep2Body.input ?? []).find(
            (item) => item.type === "function_call_output" && item.call_id === "call_run_cmd",
          );
          assert.include(cmdOutput?.output ?? "", "cmd-consent-ok");

          const recordsAfterT2 = yield* workflow.projectionStore.getThreadRecords(threadId, [
            "turnItems",
          ]);
          const refusalItem = recordsAfterT2.turnItems.find(
            (item) =>
              item.type === "assistant_message" &&
              item.text.includes("I cannot comply with that unsafe request."),
          );
          assert.isDefined(refusalItem);

          const spendAfterT2 = yield* workflow.accounting.snapshot({ scope: "application" });
          assert.isAbove(spendAfterT2.settledSpendMicroUsd, 0);
          assert.strictEqual(spendAfterT2.activeConcurrentRequests, 0);

          // Verify zero API key leakage across persisted orchestration events and SQLite history.
          const eventLeakRows = yield* workflow.sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count
            FROM orchestration_events
            WHERE payload_json LIKE ${`%${SYNTHETIC_API_KEY}%`}
          `;
          assert.strictEqual(Number(eventLeakRows[0]?.count ?? 0), 0);
          const historyCountRows = yield* workflow.sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count
            FROM openai_conversation_history
          `;
          assert.isAbove(Number(historyCountRows[0]?.count ?? 0), 0);
          const historyLeakRows = yield* workflow.sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count
            FROM openai_conversation_history
            WHERE payload_json LIKE ${`%${SYNTHETIC_API_KEY}%`}
          `;
          assert.strictEqual(Number(historyLeakRows[0]?.count ?? 0), 0);
          const accountingLeakRows = yield* workflow.sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count
            FROM openai_api_accounting_requests
            WHERE COALESCE(settlement_detail, '') LIKE ${`%${SYNTHETIC_API_KEY}%`}
               OR COALESCE(rate_snapshot_json, '') LIKE ${`%${SYNTHETIC_API_KEY}%`}
          `;
          assert.strictEqual(Number(accountingLeakRows[0]?.count ?? 0), 0);
        }),
      ).pipe(Effect.provide(testPlatformLayer)),
  );

  it.live(
    "interrupts an in-flight SSE stream via run.interrupt, closes HTTP connection, leaves no active slot, and records a conservative hold",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const tempRoot = yield* makeTempDir("ec-openai-v2-interrupt-");
          const stateDir = NodePath.join(tempRoot, "state");
          const repoDir = NodePath.join(tempRoot, "repo");
          yield* initDisposableGitRepo(repoDir, { "README.md": "interrupt fixture\n" });

          const fixture = yield* makeOpenAIResponsesFixture({
            inputTokens: [150],
            responses: [
              {
                kind: "stalled_sse",
                gateId: "interrupt-gate",
                initialEvents: [
                  {
                    type: "response.created",
                    sequence_number: 1,
                    response: {
                      id: "resp_interrupt_1",
                      model: MODEL_LUNA,
                      status: "in_progress",
                      output: [],
                    },
                  },
                  {
                    type: "response.output_text.delta",
                    sequence_number: 2,
                    item_id: "msg_interrupt_1",
                    output_index: 0,
                    content_index: 0,
                    delta: "Partial output before cancellation\n",
                  },
                ],
              },
            ],
          });

          const workflow = yield* makeOpenAIWorkflow({
            stateDir,
            workspaceRoot: repoDir,
            transport: fixture.transport,
            syntheticApiKey: SYNTHETIC_API_KEY,
            budget: { monthlySpendLimitUsd: 5, maxConcurrentRequests: 1, maxOutputTokens: 512 },
          });

          const { threadId } = yield* createProjectAndThread(workflow, {
            workspaceRoot: repoDir,
            title: "Interrupt Test",
            runtimeMode: "approval-required",
          });

          const { cursor, runId } = yield* dispatchMessageStart(
            workflow,
            threadId,
            "Stream something long.",
          );

          // Await first SSE text arriving both at the fixture socket and persisted turn item.
          yield* fixture.awaitStreamStarted("interrupt-gate");
          yield* workflow.awaitPersistedAgentEvent(
            cursor,
            (stored) =>
              stored.event.threadId === threadId &&
              stored.event.type === "turn-item.updated" &&
              stored.event.payload.type === "assistant_message" &&
              stored.event.payload.text.includes("Partial output before cancellation"),
          );

          const beforeInterruptSeq = yield* workflow.latestSequence;
          yield* workflow.orchestrator.dispatch({
            type: "run.interrupt",
            commandId: CommandId.make("cmd-interrupt-1"),
            threadId,
            runId,
            reason: "User cancelled stream",
          });
          yield* workflow.drainEffects;

          // Prove the loopback HTTP stream closed, run became interrupted, slot is free, and hold was recorded.
          yield* fixture.awaitStreamClosed("interrupt-gate");
          const interruptedStored = yield* workflow.awaitPersistedAgentEvent(
            beforeInterruptSeq,
            (stored) =>
              stored.event.threadId === threadId &&
              stored.event.type === "run.updated" &&
              stored.event.payload.id === runId &&
              stored.event.payload.status === "interrupted",
          );
          assert.strictEqual(interruptedStored.event.type, "run.updated");

          const spend = yield* workflow.accounting.snapshot({ scope: "application" });
          assert.strictEqual(spend.activeConcurrentRequests, 0);
          assert.isAtLeast(spend.unresolvedRequestCount, 1);
          assert.isAbove(spend.unresolvedHoldMicroUsd, 0);
        }),
      ).pipe(Effect.provide(testPlatformLayer)),
  );

  it.live(
    "enforces one shared budget under contention, attributes parent/child/second-project SQL rows, and preserves history and spend across cold restart",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const tempRoot = yield* makeTempDir("ec-openai-v2-multi-");
          const stateDir = NodePath.join(tempRoot, "state");
          const repoA = NodePath.join(tempRoot, "repo-a");
          const repoB = NodePath.join(tempRoot, "repo-b");
          const markerA = `MARKER_A_${NodeCrypto.randomBytes(5).toString("hex")}`;
          const markerB = `MARKER_B_${NodeCrypto.randomBytes(5).toString("hex")}`;

          yield* initDisposableGitRepo(repoA, { "a.txt": `${markerA}\n` });
          yield* initDisposableGitRepo(repoB, { "b.txt": `${markerB}\n` });

          let parentThreadId!: ThreadId;
          let childThreadId!: ThreadId;
          let threadBId!: ThreadId;
          let projectAId!: ProjectId;
          let projectBId!: ProjectId;
          let parentRootNodeId!: string;
          let settledBeforeRestart = 0;

          // Scope 1: Parent A holds the single shared slot while Project B contends, then Child A and Project B complete.
          yield* Effect.scoped(
            Effect.gen(function* () {
              const fixture1 = yield* makeOpenAIResponsesFixture({
                inputTokens: [120, 110, 140, 115, 145],
                responses: [
                  // 1) Parent A stalls to hold the single shared concurrency slot.
                  {
                    kind: "stalled_sse",
                    gateId: "parent-hold",
                    initialEvents: [
                      {
                        type: "response.created",
                        sequence_number: 1,
                        response: {
                          id: "resp_parent_a_1",
                          model: MODEL_LUNA,
                          status: "in_progress",
                          output: [],
                        },
                      },
                      {
                        type: "response.output_text.delta",
                        sequence_number: 2,
                        item_id: "msg_parent_a_1",
                        output_index: 0,
                        content_index: 0,
                        delta: "Parent working...",
                      },
                    ],
                    afterReleaseEvents: [
                      {
                        type: "response.output_text.done",
                        sequence_number: 3,
                        item_id: "msg_parent_a_1",
                        output_index: 0,
                        content_index: 0,
                        text: "Parent working... done.",
                      },
                      {
                        type: "response.completed",
                        sequence_number: 4,
                        response: {
                          id: "resp_parent_a_1",
                          model: MODEL_LUNA,
                          status: "completed",
                          output: [
                            {
                              id: "msg_parent_a_1",
                              type: "message",
                              role: "assistant",
                              status: "completed",
                              content: [
                                {
                                  type: "output_text",
                                  text: "Parent working... done.",
                                  annotations: [],
                                },
                              ],
                            },
                          ],
                          usage: { input_tokens: 120, output_tokens: 20 },
                        },
                      },
                    ],
                  },
                  // 2) Child A Step 1: read a.txt in Project A.
                  {
                    kind: "sse",
                    events: makeFunctionCallsSseEvents({
                      responseId: "resp_child_a_1",
                      calls: [
                        {
                          call_id: "call_child_read_a",
                          name: "ec_ws_read",
                          arguments: JSON.stringify({ path: "a.txt", start_line: 1, end_line: 1 }),
                        },
                      ],
                      usage: { input_tokens: 110, output_tokens: 18 },
                    }),
                  },
                  // 3) Child A Step 2: complete.
                  {
                    kind: "sse",
                    events: makeTextSseEvents({
                      responseId: "resp_child_a_2",
                      text: "Child verified repo A.",
                      usage: { input_tokens: 140, output_tokens: 14 },
                    }),
                  },
                  // 4) Project B Step 1: read b.txt in Project B (isolated from repo A).
                  {
                    kind: "sse",
                    events: makeFunctionCallsSseEvents({
                      responseId: "resp_proj_b_1",
                      calls: [
                        {
                          call_id: "call_b_read_b",
                          name: "ec_ws_read",
                          arguments: JSON.stringify({ path: "b.txt", start_line: 1, end_line: 1 }),
                        },
                      ],
                      usage: { input_tokens: 115, output_tokens: 18 },
                    }),
                  },
                  // 5) Project B Step 2: complete.
                  {
                    kind: "sse",
                    events: makeTextSseEvents({
                      responseId: "resp_proj_b_2",
                      text: "Project B verified repo B.",
                      usage: { input_tokens: 145, output_tokens: 14 },
                    }),
                  },
                ],
              });

              const workflow1 = yield* makeOpenAIWorkflow({
                stateDir,
                workspaceRoot: repoA,
                transport: fixture1.transport,
                syntheticApiKey: SYNTHETIC_API_KEY,
                budget: {
                  monthlySpendLimitUsd: 5,
                  maxConcurrentRequests: 1,
                  maxOutputTokens: 512,
                },
              });

              const a = yield* createProjectAndThread(workflow1, {
                workspaceRoot: repoA,
                title: "Project A Parent",
                runtimeMode: "full-access",
              });
              const b = yield* createProjectAndThread(workflow1, {
                workspaceRoot: repoB,
                title: "Project B Isolated",
                runtimeMode: "full-access",
              });
              projectAId = a.project.id;
              projectBId = b.project.id;
              parentThreadId = a.threadId;
              threadBId = b.threadId;

              // Start Parent A and hold its single shared concurrency slot.
              const { cursor: pCursor, runId: parentRunId } = yield* dispatchMessageStart(
                workflow1,
                parentThreadId,
                "Hold the slot while we test contention and delegation.",
              );
              yield* fixture1.awaitStreamStarted("parent-hold");

              const parentRecords = yield* workflow1.projectionStore.getThreadRecords(
                parentThreadId,
                ["runs"],
              );
              const activeParentRun = parentRecords.runs.find((r) => r.id === parentRunId);
              assert.isDefined(activeParentRun);
              assert.isNotNull(activeParentRun!.rootNodeId);
              parentRootNodeId = activeParentRun!.rootNodeId!;

              // While Parent A holds the 1 shared slot, Project B contends and MUST be rejected by concurrency_limit_exceeded.
              const { cursor: bContendCursor, runId: bContendRunId } = yield* dispatchMessageStart(
                workflow1,
                threadBId,
                "Contend while Project A holds the slot.",
              );
              const bContendFailed = yield* workflow1.awaitPersistedAgentEvent(
                bContendCursor,
                (stored) =>
                  stored.event.threadId === threadBId &&
                  stored.event.type === "run.updated" &&
                  stored.event.payload.id === bContendRunId &&
                  stored.event.payload.status === "failed",
              );
              assert.strictEqual(bContendFailed.event.type, "run.updated");
              const bContendRecords = yield* workflow1.projectionStore.getThreadRecords(threadBId, [
                "turnItems",
              ]);
              const bContendErrorItem = bContendRecords.turnItems.find(
                (item) => item.runId === bContendRunId && item.type === "error",
              );
              assert.isDefined(bContendErrorItem);
              if (bContendErrorItem !== undefined && bContendErrorItem.type === "error") {
                assert.strictEqual(bContendErrorItem.failure.class, "usage_limit");
                assert.strictEqual(bContendErrorItem.failure.code, "concurrency_limit_exceeded");
              }

              // Dispatch delegated_task.request while Parent A is STILL active (no workspaceStrategy).
              const delegateCursor = yield* workflow1.latestSequence;
              yield* workflow1.orchestrator.dispatch({
                type: "delegated_task.request",
                createdBy: "agent",
                creationSource: "server",
                commandId: CommandId.make("cmd-delegate-child-1"),
                parentThreadId,
                parentRunId,
                parentNodeId: activeParentRun!.rootNodeId!,
                task: TrimmedNonEmptyString.make("Read a.txt in Project A."),
                title: TrimmedNonEmptyString.make("Child Reader A"),
                modelSelection: {
                  instanceId: workflow1.instanceId,
                  model: MODEL_LUNA,
                },
                runtimeMode: "full-access",
                interactionMode: "default",
              });

              const subagentStored = yield* workflow1.awaitPersistedAgentEvent(
                delegateCursor,
                (stored) =>
                  stored.event.threadId === parentThreadId &&
                  stored.event.type === "subagent.updated" &&
                  stored.event.payload.childThreadId !== null,
              );
              assert.strictEqual(subagentStored.event.type, "subagent.updated");
              childThreadId =
                subagentStored.event.type === "subagent.updated"
                  ? subagentStored.event.payload.childThreadId!
                  : ThreadId.make("unreachable");

              // Release Parent A so it finishes and frees the shared slot, then drain to start & finish Child A.
              yield* fixture1.release("parent-hold");
              const parentCompleted = yield* awaitRunWaitingAndFinalize(
                workflow1,
                parentThreadId,
                parentRunId,
                pCursor,
              );
              assert.strictEqual(parentCompleted.event.type, "run.updated");
              if (parentCompleted.event.type === "run.updated") {
                assert.strictEqual(parentCompleted.event.payload.status, "completed");
              }

              yield* workflow1.drainEffects;
              const childRunStored = yield* workflow1.awaitPersistedAgentEvent(
                delegateCursor,
                (stored) =>
                  stored.event.threadId === childThreadId &&
                  stored.event.type === "run.updated" &&
                  (stored.event.payload.status === "waiting" ||
                    stored.event.payload.status === "completed"),
              );
              if (childRunStored.event.type === "run.updated") {
                const childDone = yield* awaitRunWaitingAndFinalize(
                  workflow1,
                  childThreadId,
                  childRunStored.event.payload.id,
                  delegateCursor,
                );
                assert.strictEqual(childDone.event.type, "run.updated");
                if (childDone.event.type === "run.updated") {
                  assert.strictEqual(childDone.event.payload.status, "completed");
                }
              }

              // Now run Project B cleanly on the freed slot and confirm strict project isolation.
              const { cursor: bRunCursor, runId: bRunId } = yield* dispatchMessageStart(
                workflow1,
                threadBId,
                "Read b.txt in Project B.",
              );
              const bCompleted = yield* awaitRunWaitingAndFinalize(
                workflow1,
                threadBId,
                bRunId,
                bRunCursor,
              );
              assert.strictEqual(bCompleted.event.type, "run.updated");
              if (bCompleted.event.type === "run.updated") {
                assert.strictEqual(bCompleted.event.payload.status, "completed");
              }

              // Verify Child A saw markerA and Project B saw markerB with zero cross-project bleed.
              const genBodies = fixture1.requests
                .filter((r) => r.path === "/v1/responses")
                .map((r) => JSON.stringify(r.body));
              assert.include(genBodies[2] ?? "", markerA);
              assert.notInclude(genBodies[2] ?? "", markerB);
              assert.include(genBodies[4] ?? "", markerB);
              assert.notInclude(genBodies[4] ?? "", markerA);

              // Verify listAttribution by project, thread, rootNodeId (agentId), and parentThreadId.
              const attrProjectA = yield* workflow1.accounting.listAttribution({
                ecProjectId: projectAId,
              });
              const attrProjectB = yield* workflow1.accounting.listAttribution({
                ecProjectId: projectBId,
              });
              const attrParentThread = yield* workflow1.accounting.listAttribution({
                threadId: parentThreadId,
              });
              const attrChildThread = yield* workflow1.accounting.listAttribution({
                threadId: childThreadId,
              });
              const attrByParent = yield* workflow1.accounting.listAttribution({
                parentThreadId,
              });
              const attrByRootNode = yield* workflow1.accounting.listAttribution({
                agentId: parentRootNodeId,
              });

              assert.isAtLeast(attrProjectA.length, 2);
              assert.strictEqual(attrProjectB.length, 1);
              assert.strictEqual(attrProjectB[0]!.ecProjectId, projectBId);
              assert.strictEqual(attrParentThread.length, 1);
              assert.strictEqual(attrParentThread[0]!.settledRequestCount, 1);
              assert.strictEqual(attrChildThread.length, 1);
              assert.strictEqual(attrChildThread[0]!.settledRequestCount, 2);
              assert.strictEqual(attrChildThread[0]!.parentThreadId, parentThreadId);
              assert.strictEqual(attrByParent.length, 1);
              assert.strictEqual(attrByParent[0]!.threadId, childThreadId);
              assert.strictEqual(attrByRootNode.length, 1);
              assert.strictEqual(attrByRootNode[0]!.agentId, parentRootNodeId);

              // Verify per-attempt and per-step SQLite accounting rows directly.
              const sqlRows = yield* workflow1.sql<{
                readonly status: string;
                readonly slot_active: number;
                readonly ec_project_id: string | null;
                readonly thread_id: string | null;
                readonly parent_thread_id: string | null;
                readonly run_attempt_id: string | null;
                readonly logical_step: number | null;
              }>`
                SELECT status, slot_active, ec_project_id, thread_id, parent_thread_id, run_attempt_id, logical_step
                FROM openai_api_accounting_requests
                ORDER BY reserved_at_ms ASC, logical_step ASC
              `;
              assert.strictEqual(sqlRows.length, 5);
              assert.isTrue(
                sqlRows.every((row) => row.status === "settled" && row.slot_active === 0),
              );
              assert.isTrue(sqlRows.every((row) => row.run_attempt_id !== null));
              const childSteps = sqlRows
                .filter((row) => row.thread_id === childThreadId)
                .map((row) => row.logical_step);
              assert.deepStrictEqual(childSteps, [0, 1]);

              const snap1 = yield* workflow1.accounting.snapshot({ scope: "application" });
              settledBeforeRestart = snap1.settledSpendMicroUsd;
              assert.isAbove(settledBeforeRestart, 0);
            }),
          );

          // Scope 2: Cold restart against the exact same SQLite stateDir.
          yield* Effect.scoped(
            Effect.gen(function* () {
              const fixture2 = yield* makeOpenAIResponsesFixture({
                inputTokens: [210],
                responses: [
                  {
                    kind: "sse",
                    events: makeTextSseEvents({
                      responseId: "resp_after_restart_1",
                      text: "Continued cleanly after restart.",
                      usage: { input_tokens: 210, output_tokens: 16 },
                    }),
                  },
                ],
              });

              const workflow2 = yield* makeOpenAIWorkflow({
                stateDir,
                workspaceRoot: repoA,
                transport: fixture2.transport,
                syntheticApiKey: SYNTHETIC_API_KEY,
                budget: {
                  monthlySpendLimitUsd: 5,
                  maxConcurrentRequests: 1,
                  maxOutputTokens: 512,
                },
              });

              const snapBeforeMsg = yield* workflow2.accounting.snapshot({ scope: "application" });
              assert.strictEqual(snapBeforeMsg.settledSpendMicroUsd, settledBeforeRestart);

              const { cursor: rCursor, runId: rRunId } = yield* dispatchMessageStart(
                workflow2,
                parentThreadId,
                "Follow up after server restart.",
              );
              const rCompleted = yield* awaitRunWaitingAndFinalize(
                workflow2,
                parentThreadId,
                rRunId,
                rCursor,
              );
              assert.strictEqual(rCompleted.event.type, "run.updated");
              if (rCompleted.event.type === "run.updated") {
                assert.strictEqual(rCompleted.event.payload.status, "completed");
              }

              // Outgoing request after restart MUST replay prior committed conversation history.
              const postRestartReq = fixture2.requests.find((r) => r.path === "/v1/responses");
              assert.isDefined(postRestartReq);
              const serializedInput = JSON.stringify(
                (postRestartReq!.body as { readonly input?: unknown }).input ?? [],
              );
              assert.include(serializedInput, "Parent working... done.");
              assert.include(serializedInput, "Follow up after server restart.");

              const snapAfterMsg = yield* workflow2.accounting.snapshot({ scope: "application" });
              assert.isAbove(snapAfterMsg.settledSpendMicroUsd, settledBeforeRestart);
              assert.strictEqual(snapAfterMsg.activeConcurrentRequests, 0);
            }),
          );
        }),
      ).pipe(Effect.provide(testPlatformLayer)),
  );

  it.live(
    "coalesces 1-character SSE deltas into bounded persisted turn-item events and bounded projected subscribeThread UTF-8 RPC bytes",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const tempRoot = yield* makeTempDir("ec-openai-v2-coalesce-");
          const stateDir = NodePath.join(tempRoot, "state");
          const repoDir = NodePath.join(tempRoot, "repo");
          yield* initDisposableGitRepo(repoDir, { "index.txt": "coalesce fixture\n" });

          const fullText = Array.from({ length: 400 }, (_, i) =>
            String.fromCharCode(97 + (i % 26)),
          ).join("");
          const singleCharChunks = Array.from(fullText);

          const fixture = yield* makeOpenAIResponsesFixture({
            inputTokens: [100],
            responses: [
              {
                kind: "sse",
                events: makeTextSseEvents({
                  responseId: "resp_coalesce_1",
                  text: fullText,
                  deltaChunks: singleCharChunks,
                  usage: { input_tokens: 100, output_tokens: 100 },
                }),
              },
            ],
          });

          const workflow = yield* makeOpenAIWorkflow({
            stateDir,
            workspaceRoot: repoDir,
            transport: fixture.transport,
            syntheticApiKey: SYNTHETIC_API_KEY,
            budget: { monthlySpendLimitUsd: 5, maxConcurrentRequests: 1, maxOutputTokens: 512 },
          });

          const { threadId } = yield* createProjectAndThread(workflow, {
            workspaceRoot: repoDir,
            title: "Coalesce Streaming Test",
            runtimeMode: "approval-required",
          });

          const { cursor, runId } = yield* dispatchMessageStart(
            workflow,
            threadId,
            "Stream 400 single-character deltas.",
          );
          const completed = yield* awaitRunWaitingAndFinalize(workflow, threadId, runId, cursor);
          assert.strictEqual(completed.event.type, "run.updated");
          if (completed.event.type === "run.updated") {
            assert.strictEqual(completed.event.payload.status, "completed");
          }

          const persistedEvents: Array<OrchestrationV2StoredEvent> = [];
          yield* Stream.runForEach(
            workflow.eventStore.readAgentEvents({ threadId, afterSequence: cursor }),
            (stored) =>
              Effect.sync(() => {
                persistedEvents.push(stored);
              }),
          );

          const assistantItemEvents = persistedEvents.filter(
            (stored) =>
              stored.event.type === "turn-item.updated" &&
              stored.event.payload.type === "assistant_message" &&
              stored.event.payload.runId === runId,
          );

          // 400 single-character SSE deltas must coalesce into far fewer emitted turn-item updates.
          assert.isAbove(assistantItemEvents.length, 0);
          assert.isBelow(assistantItemEvents.length, 60);

          const finalAssistant = assistantItemEvents.at(-1);
          assert.isDefined(finalAssistant);
          if (
            finalAssistant !== undefined &&
            finalAssistant.event.type === "turn-item.updated" &&
            finalAssistant.event.payload.type === "assistant_message"
          ) {
            assert.strictEqual(finalAssistant.event.payload.text, fullText);
          }

          // Measure projected subscribeThread UTF-8 RPC bytes following ThreadTransportPerformance.test.ts.
          let totalProjectedRpcBytes = 0;
          for (const stored of assistantItemEvents) {
            const wireEvent = projectDomainEventForWire(stored.event);
            const streamItem: OrchestrationV2ThreadStreamItem = {
              kind: "event",
              sequence: stored.sequence,
              event: wireEvent,
            };
            totalProjectedRpcBytes += encodedThreadStreamChunkBytes(streamItem);
          }
          assert.isAbove(totalProjectedRpcBytes, 0);
          assert.isBelow(totalProjectedRpcBytes, 64_000);
        }),
      ).pipe(Effect.provide(testPlatformLayer)),
  );
});

export { ProviderInstanceId };
