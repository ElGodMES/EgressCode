// @effect-diagnostics nodeBuiltinImport:off -- Uses Node fs/os/path to stage isolated disposable one-use secret files outside the repository.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@egresscode/contracts";
import * as HostProcess from "@egresscode/shared/HostProcess";
import {
  createOpenAIClient,
  getOpenAIModelProfile,
  OPENAI_API_BASE_URL,
  OpenAIGateError,
  OpenAISdkError,
  OpenAISdkTestTransport,
  snapshotOpenAIModelRates,
  type OpenAIAccountingService,
  type OpenAIReservation,
  type OpenAISpendSnapshot,
} from "@egresscode/provider-openai/server";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import {
  LIVE_VERIFY_AUTH_ONLY_ENV,
  LIVE_VERIFY_KEY_FILE_ENV,
  LIVE_VERIFY_MAX_USD_ENV,
  LIVE_VERIFY_OPT_IN_ENV,
  LIVE_VERIFY_ORG_ID_ENV,
  LIVE_VERIFY_PROJECT_ID_ENV,
  resolveDefaultRepositoryRoot,
  runVerifyOpenAICli,
} from "../../../scripts/verify-openai.ts";
import {
  makeOpenAIResponsesFixture,
  type ScriptedOpenAIHttpResponse,
} from "./OpenAIResponsesFixture.ts";
import {
  buildReadProofStep1Params,
  classifyReadProofError,
  makeBoundedReadProofAccounting,
  makeGuardedReadProofFetch,
  OpenAIReadProofGuardError,
  READ_PROOF_AGGREGATE_CAP_MICRO_USD,
  READ_PROOF_CONSERVATIVE_DEBIT_PER_ATTEMPT_MICRO_USD,
  READ_PROOF_MODEL_ID,
  READ_PROOF_USD1_AGGREGATE_CAP_MICRO_USD,
  READ_PROOF_USD10_AGGREGATE_CAP_MICRO_USD,
  resolveReadProofAggregateCapMicroUsd,
  runIsolatedOpenAIAuthCheck,
  runIsolatedOpenAIReadProof,
  runOpenAIReadProof,
  verifyPinnedLunaCatalogProfile,
} from "./OpenAIWorkflow.ts";

const SYNTHETIC_MARKER = "0123456789abcdef0123456789abcdef";
const SYNTHETIC_KEY = "sk-offline-verify-synthetic-key-9876543210abcdef";

async function withAmbientOpenAIScopeEnv<A>(
  ambient: { readonly orgId: string; readonly projectId: string },
  run: () => Promise<A>,
): Promise<A> {
  const prevOrg = process.env["OPENAI_ORG_ID"];
  const prevProject = process.env["OPENAI_PROJECT_ID"];
  process.env["OPENAI_ORG_ID"] = ambient.orgId;
  process.env["OPENAI_PROJECT_ID"] = ambient.projectId;
  try {
    return await run();
  } finally {
    if (prevOrg === undefined) {
      delete process.env["OPENAI_ORG_ID"];
    } else {
      process.env["OPENAI_ORG_ID"] = prevOrg;
    }
    if (prevProject === undefined) {
      delete process.env["OPENAI_PROJECT_ID"];
    } else {
      process.env["OPENAI_PROJECT_ID"] = prevProject;
    }
  }
}

function makeHappyStep1Response(options?: {
  readonly model?: string | undefined;
  readonly callId?: string | undefined;
  readonly toolName?: string | undefined;
  readonly args?: string | undefined;
  readonly status?: string | undefined;
  readonly inputTokens?: number | undefined;
  readonly outputTokens?: number | undefined;
  readonly extraCall?: boolean | undefined;
}): ScriptedOpenAIHttpResponse {
  const output: Array<Record<string, unknown>> = [
    {
      id: "fc_proof_1",
      type: "function_call",
      call_id: options?.callId ?? "call_proof_read_1",
      name: options?.toolName ?? "ec_ws_read",
      arguments: options?.args ?? "{}",
      status: "completed",
    },
  ];
  if (options?.extraCall) {
    output.push({
      id: "fc_proof_2",
      type: "function_call",
      call_id: "call_proof_extra_2",
      name: "ec_ws_read",
      arguments: "{}",
      status: "completed",
    });
  }
  return {
    kind: "json",
    body: {
      id: "resp_proof_step1",
      object: "response",
      model: options?.model ?? READ_PROOF_MODEL_ID,
      status: options?.status ?? "completed",
      output,
      usage: {
        input_tokens: options?.inputTokens ?? 96,
        output_tokens: options?.outputTokens ?? 18,
        total_tokens: (options?.inputTokens ?? 96) + (options?.outputTokens ?? 18),
      },
    },
  };
}

function makeHappyStep2Response(options?: {
  readonly model?: string | undefined;
  readonly text?: string | undefined;
  readonly status?: string | undefined;
  readonly inputTokens?: number | undefined;
  readonly outputTokens?: number | undefined;
  readonly includeToolCall?: boolean | undefined;
}): ScriptedOpenAIHttpResponse {
  const output: Array<Record<string, unknown>> = options?.includeToolCall
    ? [
        {
          id: "fc_step2_unexpected",
          type: "function_call",
          call_id: "call_step2_extra",
          name: "ec_ws_read",
          arguments: "{}",
          status: "completed",
        },
      ]
    : [
        {
          id: "msg_proof_step2",
          type: "message",
          role: "assistant",
          status: "completed",
          content: [
            {
              type: "output_text",
              text: options?.text ?? SYNTHETIC_MARKER,
              annotations: [],
            },
          ],
        },
      ];
  return {
    kind: "json",
    body: {
      id: "resp_proof_step2",
      object: "response",
      model: options?.model ?? READ_PROOF_MODEL_ID,
      status: options?.status ?? "completed",
      output,
      usage: {
        input_tokens: options?.inputTokens ?? 140,
        output_tokens: options?.outputTokens ?? 16,
        total_tokens: (options?.inputTokens ?? 140) + (options?.outputTokens ?? 16),
      },
    },
  };
}

function makeRolloverDelegateAccounting(options?: {
  readonly simulateRolloverAfterReserve?: number | undefined;
  readonly failSettle?: boolean | undefined;
}): {
  readonly service: OpenAIAccountingService;
  readonly reserveCount: () => number;
} {
  let reserves = 0;
  let periodIndex = 0;
  let settledSpendMicroUsd = 0;
  let activeReservedMicroUsd = 0;

  const lunaRates = snapshotOpenAIModelRates(getOpenAIModelProfile(READ_PROOF_MODEL_ID)!);

  const currentSnapshot = (): OpenAISpendSnapshot => ({
    scope: "application",
    checkedAt: "2026-12-15T00:00:00.000Z",
    periodStartAt: periodIndex === 0 ? "2026-12-01T00:00:00.000Z" : "2027-01-01T00:00:00.000Z",
    periodEndAt: periodIndex === 0 ? "2027-01-01T00:00:00.000Z" : "2027-02-01T00:00:00.000Z",
    periodStartMs: periodIndex === 0 ? 1_796_083_200_000 : 1_798_761_600_000,
    periodEndMs: periodIndex === 0 ? 1_798_761_600_000 : 1_801_440_000_000,
    anchorDay: 1,
    policyFingerprint: "proof-fp-1",
    monthlySpendLimitMicroUsd: READ_PROOF_AGGREGATE_CAP_MICRO_USD,
    settledSpendMicroUsd,
    activeReservedMicroUsd,
    unresolvedHoldMicroUsd: 0,
    totalCommittedMicroUsd: settledSpendMicroUsd + activeReservedMicroUsd,
    remainingMicroUsd: Math.max(
      0,
      READ_PROOF_AGGREGATE_CAP_MICRO_USD - (settledSpendMicroUsd + activeReservedMicroUsd),
    ),
    activeConcurrentRequests: activeReservedMicroUsd > 0 ? 1 : 0,
    maxConcurrentRequests: 1,
    maxOutputTokens: 512,
    unresolvedRequestCount: 0,
    blockedByZeroCap: false,
    isLocalEstimateOnly: true,
  });

  const service: OpenAIAccountingService = {
    snapshot: () => Effect.succeed(currentSnapshot()),
    scan: () => Effect.succeed([]),
    listAttribution: () => Effect.succeed([]),
    reserve: (quote) =>
      Effect.sync(() => {
        reserves += 1;
        activeReservedMicroUsd = 100;
        const snap = currentSnapshot();
        const reservation: OpenAIReservation = {
          requestId: quote.requestId,
          reservedUpperBoundMicroUsd: 100,
          enforcedMaxOutputTokens: quote.requestedMaxOutputTokens ?? 512,
          countedInputTokens: quote.countedInputTokens,
          worstCaseCacheWriteTtl: quote.worstCaseCacheWriteTtl === "12h" ? "12h" : "30m",
          periodStartAt: snap.periodStartAt,
          periodEndAt: snap.periodEndAt,
          periodStartMs: snap.periodStartMs,
          periodEndMs: snap.periodEndMs,
          policyFingerprint: snap.policyFingerprint,
          rateSnapshot: lunaRates,
          status: "reserved",
        };
        return reservation;
      }),
    settle: () => {
      if (options?.failSettle) {
        return Effect.fail(
          new OpenAIGateError({
            code: "reservation_not_found",
            detail: "Simulated settlement failure.",
          }),
        );
      }
      return Effect.sync(() => {
        activeReservedMicroUsd = 0;
        settledSpendMicroUsd += 20;
        if (
          options?.simulateRolloverAfterReserve !== undefined &&
          reserves >= options.simulateRolloverAfterReserve
        ) {
          // Simulate UTC month rollover resetting the underlying ledger period to zero.
          periodIndex = 1;
          settledSpendMicroUsd = 0;
        }
      });
    },
  };

  return { service, reserveCount: () => reserves };
}

async function runSignalAbortScenario(input: {
  readonly signalName: "SIGINT" | "SIGTERM";
  readonly sigKeyFile: string;
  readonly mockRepo: string;
  readonly tempBaseDir: string;
}): Promise<{
  readonly result: Awaited<ReturnType<typeof runVerifyOpenAICli>>;
  readonly callsDuringSignal: number;
  readonly abortedInFlight: boolean;
}> {
  const controller = new AbortController();
  let callsDuringSignal = 0;
  let abortedInFlight = false;
  const signalStubFetch: typeof globalThis.fetch = async (_input, init) => {
    callsDuringSignal += 1;
    if (callsDuringSignal === 1) {
      return new Response(
        JSON.stringify({
          object: "list",
          has_more: false,
          data: [{ id: READ_PROOF_MODEL_ID, created: 1, owned_by: "openai" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return await new Promise<Response>((_resolve, reject) => {
      const onAbort = () => {
        abortedInFlight = true;
        reject(new DOMException("Aborted", "AbortError"));
      };
      if (init?.signal?.aborted) {
        onAbort();
        return;
      }
      init?.signal?.addEventListener("abort", onAbort, { once: true });
      controller.abort(input.signalName);
    });
  };
  const result = await runVerifyOpenAICli({
    env: {
      [LIVE_VERIFY_OPT_IN_ENV]: "1",
      [LIVE_VERIFY_KEY_FILE_ENV]: input.sigKeyFile,
    },
    argv: [],
    projectRoot: input.mockRepo,
    tempBaseDir: input.tempBaseDir,
    abortSignal: controller.signal,
    writeLine: () => undefined,
    fixtureTransport: {
      baseURL: OPENAI_API_BASE_URL,
      fetch: signalStubFetch,
    },
    fixedMarkerHex: SYNTHETIC_MARKER,
  });
  return { result, callsDuringSignal, abortedInFlight };
}

describe("OpenAIWorkflow guarded synthetic read proof (offline)", () => {
  it.live(
    "completes full isolated read proof via verify-openai CLI against loopback fixture, wipes one-use key, cleans state, and emits zero sensitive data",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fixture = yield* makeOpenAIResponsesFixture({
            models: [{ id: READ_PROOF_MODEL_ID, created: 1_750_000_000, owned_by: "openai" }],
            inputTokens: [96, 140],
            responses: [makeHappyStep1Response(), makeHappyStep2Response()],
          });

          const outerTemp = yield* Effect.promise(() =>
            NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "ec-openai-cli-test-")),
          );
          const keyFile = NodePath.join(outerTemp, "one-use-key.txt");
          const tempBaseDir = NodePath.join(outerTemp, "work");
          yield* Effect.promise(() => NodeFSP.mkdir(tempBaseDir, { recursive: true }));
          yield* Effect.promise(() =>
            NodeFSP.writeFile(keyFile, `${SYNTHETIC_KEY}\n`, { mode: 0o600 }),
          );

          const lines: Array<string> = [];
          try {
            const { exitCode, summary } = yield* Effect.promise(() =>
              runVerifyOpenAICli({
                env: {
                  [LIVE_VERIFY_OPT_IN_ENV]: "1",
                  [LIVE_VERIFY_KEY_FILE_ENV]: keyFile,
                },
                argv: [],
                projectRoot: process.cwd(),
                tempBaseDir,
                writeLine: (line) => lines.push(line),
                fixtureTransport: fixture.transport,
                fixedMarkerHex: SYNTHETIC_MARKER,
              }),
            );

            assert.strictEqual(exitCode, 0, JSON.stringify(summary));
            assert.strictEqual(summary.outcome, "passed");
            assert.isTrue("model" in summary);
            if (summary.outcome === "passed" && "model" in summary) {
              assert.strictEqual(summary.model, READ_PROOF_MODEL_ID);
              assert.strictEqual(summary.discoveredModelCount, 1);
              assert.strictEqual(summary.generationCount, 2);
              assert.strictEqual(summary.mcpReadCount, 1);
              assert.strictEqual(summary.step1CountedInputTokens, 96);
              assert.strictEqual(summary.step2CountedInputTokens, 140);
              assert.strictEqual(summary.totalInputTokens, 236);
              assert.strictEqual(summary.totalOutputTokens, 34);
              assert.strictEqual(
                summary.conservativeDebitedMicroUsd,
                READ_PROOF_CONSERVATIVE_DEBIT_PER_ATTEMPT_MICRO_USD * 2,
              );
              assert.strictEqual(summary.aggregateCapMicroUsd, READ_PROOF_AGGREGATE_CAP_MICRO_USD);
              assert.isAtLeast(summary.settledCostMicroUsd, 1);
              assert.strictEqual(summary.ledgerCommittedMicroUsd, summary.settledCostMicroUsd);
            }

            // Exactly 5 ordered SDK requests: models -> count1 -> gen1 -> count2 -> gen2.
            assert.deepStrictEqual(
              fixture.requests.map((r) => `${r.method} ${r.path}`),
              [
                "GET /v1/models",
                "POST /v1/responses/input_tokens",
                "POST /v1/responses",
                "POST /v1/responses/input_tokens",
                "POST /v1/responses",
              ],
            );

            // Verify step 2 request had zero tools and carried only the marker + matching call_id.
            const step2Body = fixture.requests[4]!.body as Record<string, unknown>;
            assert.isUndefined(step2Body.tools);
            assert.isUndefined(step2Body.tool_choice);
            assert.strictEqual(step2Body.model, READ_PROOF_MODEL_ID);
            assert.strictEqual(step2Body.service_tier, "default");
            assert.deepStrictEqual(step2Body.reasoning, { effort: "none" });
            assert.strictEqual(step2Body.store, false);
            assert.strictEqual(step2Body.stream, false);
            assert.strictEqual(step2Body.max_output_tokens, 512);

            // One-use secret file MUST be deleted.
            const keyExists = yield* Effect.promise(() =>
              NodeFSP.access(keyFile).then(
                () => true,
                () => false,
              ),
            );
            assert.isFalse(keyExists);

            // Disposable state directory MUST be cleaned up.
            const remainingTempDirs = yield* Effect.promise(() => NodeFSP.readdir(tempBaseDir));
            assert.deepStrictEqual(remainingTempDirs, []);

            // Output MUST contain zero credentials, markers, or file paths.
            const serializedOutput = lines.join("\n");
            assert.strictEqual(lines.length, 1);
            assert.notInclude(serializedOutput, SYNTHETIC_KEY);
            assert.notInclude(serializedOutput, SYNTHETIC_MARKER);
            assert.notInclude(serializedOutput, keyFile);
            assert.notInclude(serializedOutput, tempBaseDir);
          } finally {
            yield* Effect.promise(() =>
              NodeFSP.rm(outerTemp, { recursive: true, force: true }).catch(() => undefined),
            );
          }
        }),
      ),
  );

  it.live(
    "enforces nonresetting aggregate cap across UTC rollover, low headroom, boundary+1 token counts, unsettled accounting, and third-call caps",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          verifyPinnedLunaCatalogProfile();

          // 1) Boundary+1 counted input tokens (16,001) refused BEFORE any /v1/responses generation.
          const boundaryFixture = yield* makeOpenAIResponsesFixture({
            models: [{ id: READ_PROOF_MODEL_ID }],
            inputTokens: [16_001],
            responses: [makeHappyStep1Response()],
          });
          const boundaryClient = yield* createOpenAIClient({
            apiKey: SYNTHETIC_KEY,
            target: {},
          }).pipe(Effect.provideService(OpenAISdkTestTransport, boundaryFixture.transport));
          const boundaryAccounting = makeRolloverDelegateAccounting();
          const boundaryExit = yield* Effect.exit(
            runOpenAIReadProof({
              client: boundaryClient,
              accounting: boundaryAccounting.service,
              readMarker: () =>
                Effect.succeed(`proof.txt L1-1/1 (text, 33B)\n1| ${SYNTHETIC_MARKER}`),
              expectedMarker: SYNTHETIC_MARKER,
            }),
          );
          assert.isTrue(Exit.isFailure(boundaryExit));
          assert.strictEqual(boundaryAccounting.reserveCount(), 0);
          assert.strictEqual(
            boundaryFixture.requests.filter((r) => r.path === "/v1/responses").length,
            0,
          );

          // 2) Low aggregate headroom (5,000 micro-USD) across UTC month rollover:
          // Step 1 debits 4,682; underlying ledger rolls over to 0 spent; Step 2 MUST STILL BE REFUSED!
          const rolloverFixture = yield* makeOpenAIResponsesFixture({
            models: [{ id: READ_PROOF_MODEL_ID }],
            inputTokens: [100, 120],
            responses: [makeHappyStep1Response(), makeHappyStep2Response()],
          });
          const rolloverClient = yield* createOpenAIClient({
            apiKey: SYNTHETIC_KEY,
            target: {},
          }).pipe(Effect.provideService(OpenAISdkTestTransport, rolloverFixture.transport));
          const rolloverDelegate = makeRolloverDelegateAccounting({
            simulateRolloverAfterReserve: 1,
          });
          const rolloverExit = yield* Effect.exit(
            runOpenAIReadProof({
              client: rolloverClient,
              accounting: rolloverDelegate.service,
              readMarker: () =>
                Effect.succeed(`proof.txt L1-1/1 (text, 33B)\n1| ${SYNTHETIC_MARKER}`),
              expectedMarker: SYNTHETIC_MARKER,
              aggregateCapMicroUsd: 5_000,
            }),
          );
          assert.isTrue(Exit.isFailure(rolloverExit));
          // Only Step 1 reached delegate.reserve; Step 2 was blocked by the nonresetting cap.
          assert.strictEqual(rolloverDelegate.reserveCount(), 1);
          assert.strictEqual(
            rolloverFixture.requests.filter((r) => r.path === "/v1/responses").length,
            1,
          );

          // 3) Third-call attempt rejected even with full 50,000 micro-USD cap.
          const thirdCallDelegate = makeRolloverDelegateAccounting();
          const bounded = makeBoundedReadProofAccounting(thirdCallDelegate.service, {
            expectedInstanceId: ProviderInstanceId.make("openai-cap-test"),
          });
          yield* bounded.tracker.debitConservativeAttempt();
          yield* bounded.tracker.debitConservativeAttempt();
          const thirdExit = yield* Effect.exit(bounded.tracker.debitConservativeAttempt());
          assert.isTrue(Exit.isFailure(thirdExit));
          if (Exit.isFailure(thirdExit)) {
            const err = thirdExit.cause.reasons[0];
            assert.isDefined(err);
          }

          // 4) Unsettled Step 1 accounting stops BEFORE MCP read or Step 2.
          const unsettledFixture = yield* makeOpenAIResponsesFixture({
            models: [{ id: READ_PROOF_MODEL_ID }],
            inputTokens: [100, 120],
            responses: [makeHappyStep1Response(), makeHappyStep2Response()],
          });
          const unsettledClient = yield* createOpenAIClient({
            apiKey: SYNTHETIC_KEY,
            target: {},
          }).pipe(Effect.provideService(OpenAISdkTestTransport, unsettledFixture.transport));
          const unsettledDelegate = makeRolloverDelegateAccounting({ failSettle: true });
          let readCalled = false;
          const unsettledExit = yield* Effect.exit(
            runOpenAIReadProof({
              client: unsettledClient,
              accounting: unsettledDelegate.service,
              readMarker: () => {
                readCalled = true;
                return Effect.succeed(`proof.txt L1-1/1 (text, 33B)\n1| ${SYNTHETIC_MARKER}`);
              },
              expectedMarker: SYNTHETIC_MARKER,
            }),
          );
          assert.isTrue(Exit.isFailure(unsettledExit));
          assert.isFalse(readCalled);
          assert.strictEqual(
            unsettledFixture.requests.filter((r) => r.path === "/v1/responses").length,
            1,
          );

          // 5) Excessive Step 1 output_tokens (513 > 512) stops BEFORE MCP read or Step 2.
          const overOutputFixture = yield* makeOpenAIResponsesFixture({
            models: [{ id: READ_PROOF_MODEL_ID }],
            inputTokens: [100],
            responses: [makeHappyStep1Response({ outputTokens: 513 })],
          });
          const overOutputClient = yield* createOpenAIClient({
            apiKey: SYNTHETIC_KEY,
            target: {},
          }).pipe(Effect.provideService(OpenAISdkTestTransport, overOutputFixture.transport));
          const overOutputExit = yield* Effect.exit(
            runOpenAIReadProof({
              client: overOutputClient,
              accounting: makeRolloverDelegateAccounting().service,
              readMarker: () =>
                Effect.succeed(`proof.txt L1-1/1 (text, 33B)\n1| ${SYNTHETIC_MARKER}`),
              expectedMarker: SYNTHETIC_MARKER,
            }),
          );
          assert.isTrue(Exit.isFailure(overOutputExit));
        }),
      ),
  );

  it.live(
    "rejects redirects, pagination, model fallback, malformed responses, extra calls, wrong markers, and live opt-in/CLI secret violations without leaking credentials",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          // 1) Redirect rejected by guarded fetch.
          const redirectFixture = yield* makeOpenAIResponsesFixture({
            models: [
              { kind: "redirect", status: 302, location: "https://example.invalid/v1/models" },
            ],
            responses: [],
          });
          const guardedRedirect = makeGuardedReadProofFetch({
            baseFetch: redirectFixture.transport.fetch!,
            allowedOrigin: new URL(redirectFixture.baseURL).origin,
            requireHttps: false,
            expectedStep1Params: buildReadProofStep1Params(),
          });
          const redirectClient = yield* createOpenAIClient({
            apiKey: SYNTHETIC_KEY,
            target: {},
          }).pipe(
            Effect.provideService(OpenAISdkTestTransport, {
              baseURL: redirectFixture.baseURL,
              fetch: guardedRedirect.fetch,
            }),
          );
          const redirectExit = yield* Effect.exit(
            runOpenAIReadProof({
              client: redirectClient,
              accounting: makeRolloverDelegateAccounting().service,
              readMarker: () =>
                Effect.succeed(`proof.txt L1-1/1 (text, 33B)\n1| ${SYNTHETIC_MARKER}`),
              expectedMarker: SYNTHETIC_MARKER,
            }),
          );
          assert.isTrue(Exit.isFailure(redirectExit));

          // 2) Models pagination (has_more: true) rejected.
          const pagedFixture = yield* makeOpenAIResponsesFixture({
            models: [
              {
                kind: "json",
                body: {
                  object: "list",
                  has_more: true,
                  data: [{ id: READ_PROOF_MODEL_ID, created: 1 }],
                },
              },
            ],
            responses: [],
          });
          const guardedPaged = makeGuardedReadProofFetch({
            baseFetch: pagedFixture.transport.fetch!,
            allowedOrigin: new URL(pagedFixture.baseURL).origin,
            requireHttps: false,
            expectedStep1Params: buildReadProofStep1Params(),
          });
          const pagedClient = yield* createOpenAIClient({
            apiKey: SYNTHETIC_KEY,
            target: {},
          }).pipe(
            Effect.provideService(OpenAISdkTestTransport, {
              baseURL: pagedFixture.baseURL,
              fetch: guardedPaged.fetch,
            }),
          );
          const pagedExit = yield* Effect.exit(
            runOpenAIReadProof({
              client: pagedClient,
              accounting: makeRolloverDelegateAccounting().service,
              readMarker: () =>
                Effect.succeed(`proof.txt L1-1/1 (text, 33B)\n1| ${SYNTHETIC_MARKER}`),
              expectedMarker: SYNTHETIC_MARKER,
            }),
          );
          assert.isTrue(Exit.isFailure(pagedExit));

          // 3) Model fallback (gpt-6.2-sol returned instead of gpt-6-luna) rejected.
          const fallbackFixture = yield* makeOpenAIResponsesFixture({
            models: [{ id: READ_PROOF_MODEL_ID }],
            inputTokens: [90],
            responses: [makeHappyStep1Response({ model: "gpt-6.2-sol" })],
          });
          const fallbackClient = yield* createOpenAIClient({
            apiKey: SYNTHETIC_KEY,
            target: {},
          }).pipe(Effect.provideService(OpenAISdkTestTransport, fallbackFixture.transport));
          const fallbackExit = yield* Effect.exit(
            runOpenAIReadProof({
              client: fallbackClient,
              accounting: makeRolloverDelegateAccounting().service,
              readMarker: () =>
                Effect.succeed(`proof.txt L1-1/1 (text, 33B)\n1| ${SYNTHETIC_MARKER}`),
              expectedMarker: SYNTHETIC_MARKER,
            }),
          );
          assert.isTrue(Exit.isFailure(fallbackExit));

          // 4) Non-empty arguments or extra tool call rejected before MCP.
          const extraCallFixture = yield* makeOpenAIResponsesFixture({
            models: [{ id: READ_PROOF_MODEL_ID }],
            inputTokens: [90],
            responses: [makeHappyStep1Response({ extraCall: true })],
          });
          const extraCallClient = yield* createOpenAIClient({
            apiKey: SYNTHETIC_KEY,
            target: {},
          }).pipe(Effect.provideService(OpenAISdkTestTransport, extraCallFixture.transport));
          let mcpTouched = false;
          const extraCallExit = yield* Effect.exit(
            runOpenAIReadProof({
              client: extraCallClient,
              accounting: makeRolloverDelegateAccounting().service,
              readMarker: () => {
                mcpTouched = true;
                return Effect.succeed(`proof.txt L1-1/1 (text, 33B)\n1| ${SYNTHETIC_MARKER}`);
              },
              expectedMarker: SYNTHETIC_MARKER,
            }),
          );
          assert.isTrue(Exit.isFailure(extraCallExit));
          assert.isFalse(mcpTouched);

          // 5) Wrong final marker in Step 2 rejected.
          const wrongMarkerFixture = yield* makeOpenAIResponsesFixture({
            models: [{ id: READ_PROOF_MODEL_ID }],
            inputTokens: [90, 120],
            responses: [
              makeHappyStep1Response(),
              makeHappyStep2Response({ text: "ffffffffffffffffffffffffffffffff" }),
            ],
          });
          const wrongMarkerClient = yield* createOpenAIClient({
            apiKey: SYNTHETIC_KEY,
            target: {},
          }).pipe(Effect.provideService(OpenAISdkTestTransport, wrongMarkerFixture.transport));
          const wrongMarkerExit = yield* Effect.exit(
            runOpenAIReadProof({
              client: wrongMarkerClient,
              accounting: makeRolloverDelegateAccounting().service,
              readMarker: () =>
                Effect.succeed(`proof.txt L1-1/1 (text, 33B)\n1| ${SYNTHETIC_MARKER}`),
              expectedMarker: SYNTHETIC_MARKER,
            }),
          );
          assert.isTrue(Exit.isFailure(wrongMarkerExit));

          // 6) Malformed JSON / 500 upstream error containing fake secret text must NOT leak in CLI output,
          // and MUST still consume the one-use key file and clean disposable state.
          const malformedFixture = yield* makeOpenAIResponsesFixture({
            models: [{ id: READ_PROOF_MODEL_ID }],
            inputTokens: [90],
            responses: [
              {
                kind: "raw",
                status: 500,
                headers: { "content-type": "text/plain" },
                body: `upstream boom ${SYNTHETIC_KEY} ${SYNTHETIC_MARKER}`,
              },
            ],
          });
          const outerTemp = yield* Effect.promise(() =>
            NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "ec-openai-cli-err-")),
          );
          const keyFile = NodePath.join(outerTemp, "err-key.txt");
          const tempBaseDir = NodePath.join(outerTemp, "work");
          yield* Effect.promise(() => NodeFSP.mkdir(tempBaseDir, { recursive: true }));
          yield* Effect.promise(() =>
            NodeFSP.writeFile(keyFile, `${SYNTHETIC_KEY}\n`, { mode: 0o600 }),
          );
          const errLines: Array<string> = [];
          try {
            const errResult = yield* Effect.promise(() =>
              runVerifyOpenAICli({
                env: { [LIVE_VERIFY_KEY_FILE_ENV]: keyFile },
                argv: [],
                projectRoot: process.cwd(),
                tempBaseDir,
                writeLine: (line) => errLines.push(line),
                fixtureTransport: malformedFixture.transport,
                fixedMarkerHex: SYNTHETIC_MARKER,
              }),
            );
            assert.strictEqual(errResult.exitCode, 1);
            assert.strictEqual(errResult.summary.outcome, "failed");
            const out = errLines.join("\n");
            assert.notInclude(out, SYNTHETIC_KEY);
            assert.notInclude(out, SYNTHETIC_MARKER);
            assert.notInclude(out, keyFile);
            assert.notInclude(out, "upstream boom");
            // No retries (maxRetries: 0).
            assert.strictEqual(
              malformedFixture.requests.filter((r) => r.path === "/v1/responses").length,
              1,
            );
            const keyStillThere = yield* Effect.promise(() =>
              NodeFSP.access(keyFile).then(
                () => true,
                () => false,
              ),
            );
            assert.isFalse(keyStillThere);
            const remaining = yield* Effect.promise(() => NodeFSP.readdir(tempBaseDir));
            assert.deepStrictEqual(remaining, []);

            // 7) CLI opt-in, argv secret, ambient env, and in-project key file rejections.
            const noOptIn = yield* Effect.promise(() =>
              runVerifyOpenAICli({
                env: {},
                argv: [],
                projectRoot: process.cwd(),
                writeLine: () => undefined,
              }),
            );
            assert.strictEqual(noOptIn.exitCode, 1);
            assert.strictEqual(
              noOptIn.summary.outcome === "failed" ? noOptIn.summary.reasonCode : "",
              "live_opt_in_required",
            );

            const argvRejected = yield* Effect.promise(() =>
              runVerifyOpenAICli({
                env: { [LIVE_VERIFY_OPT_IN_ENV]: "1" },
                argv: ["--api-key", SYNTHETIC_KEY],
                projectRoot: process.cwd(),
                writeLine: () => undefined,
              }),
            );
            assert.strictEqual(argvRejected.exitCode, 1);
            assert.strictEqual(
              argvRejected.summary.outcome === "failed" ? argvRejected.summary.reasonCode : "",
              "unexpected_cli_arguments",
            );

            const ambientRejected = yield* Effect.promise(() =>
              runVerifyOpenAICli({
                env: { [LIVE_VERIFY_OPT_IN_ENV]: "1", OPENAI_API_KEY: SYNTHETIC_KEY },
                argv: [],
                projectRoot: process.cwd(),
                writeLine: () => undefined,
              }),
            );
            assert.strictEqual(ambientRejected.exitCode, 1);
            assert.strictEqual(
              ambientRejected.summary.outcome === "failed"
                ? ambientRejected.summary.reasonCode
                : "",
              "ambient_openai_env_rejected",
            );

            const insideProjectRejected = yield* Effect.promise(() =>
              runVerifyOpenAICli({
                env: {
                  [LIVE_VERIFY_OPT_IN_ENV]: "1",
                  [LIVE_VERIFY_KEY_FILE_ENV]: NodePath.join(process.cwd(), "package.json"),
                },
                argv: [],
                projectRoot: process.cwd(),
                writeLine: () => undefined,
              }),
            );
            assert.strictEqual(insideProjectRejected.exitCode, 1);
            assert.strictEqual(
              insideProjectRejected.summary.outcome === "failed"
                ? insideProjectRejected.summary.reasonCode
                : "",
              "key_file_inside_project",
            );

            // 8) Direct isolated read proof without allowLiveHttps and without fixtureTransport fails closed.
            const liveGuardExit = yield* Effect.exit(
              runIsolatedOpenAIReadProof({
                stateDir: NodePath.join(outerTemp, "s"),
                workspaceRoot: NodePath.join(outerTemp, "w"),
                apiKey: SYNTHETIC_KEY,
              }).pipe(Effect.provide(NodeServices.layer)),
            );
            assert.isTrue(Exit.isFailure(liveGuardExit));
          } finally {
            yield* Effect.promise(() =>
              NodeFSP.rm(outerTemp, { recursive: true, force: true }).catch(() => undefined),
            );
          }
        }),
      ),
  );

  it.live(
    "preserves rejected key files untouched across parent junction into mock repo, hardlink, broad permissions, invalid size/content, and dispatches zero requests",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let fetchCalls = 0;
          const countingTransport: OpenAISdkTestTransport = {
            baseURL: "http://127.0.0.1:9/v1",
            fetch: async () => {
              fetchCalls += 1;
              throw new Error("network must never be called for rejected key files");
            },
          };

          const outerTemp = yield* Effect.promise(() =>
            NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "ec-openai-key-safety-")),
          );
          const mockRepo = NodePath.join(outerTemp, "mock-repo");
          const outsideDir = NodePath.join(outerTemp, "outside");
          const tempBaseDir = NodePath.join(outerTemp, "work");
          const junctionPath = NodePath.join(outsideDir, "repo-link");

          try {
            yield* Effect.promise(() => NodeFSP.mkdir(mockRepo, { recursive: true }));
            yield* Effect.promise(() => NodeFSP.mkdir(outsideDir, { recursive: true }));
            yield* Effect.promise(() => NodeFSP.mkdir(tempBaseDir, { recursive: true }));

            // 1) Parent junction (Windows directory junction / POSIX dir symlink) into disposable mock repo.
            const hostPlatform = yield* HostProcess.Platform;
            const repoSecretTarget = NodePath.join(mockRepo, "important-repo-file.txt");
            const repoFileContent = `${SYNTHETIC_KEY}\n`;
            yield* Effect.promise(() =>
              NodeFSP.writeFile(repoSecretTarget, repoFileContent, { mode: 0o600 }),
            );
            yield* Effect.promise(() =>
              NodeFSP.symlink(
                mockRepo,
                junctionPath,
                hostPlatform === "win32" ? "junction" : "dir",
              ),
            );
            const viaJunction = NodePath.join(junctionPath, "important-repo-file.txt");

            const junctionRes = yield* Effect.promise(() =>
              runVerifyOpenAICli({
                env: {
                  [LIVE_VERIFY_OPT_IN_ENV]: "1",
                  [LIVE_VERIFY_KEY_FILE_ENV]: viaJunction,
                },
                argv: [],
                projectRoot: mockRepo,
                tempBaseDir,
                writeLine: () => undefined,
                fixtureTransport: countingTransport,
                fixedMarkerHex: SYNTHETIC_MARKER,
              }),
            );
            assert.strictEqual(junctionRes.exitCode, 1);
            assert.strictEqual(
              junctionRes.summary.outcome === "failed" ? junctionRes.summary.reasonCode : "",
              "key_file_inside_project",
            );
            assert.strictEqual(
              yield* Effect.promise(() => NodeFSP.readFile(repoSecretTarget, "utf8")),
              repoFileContent,
              "rejected file reached through parent junction must remain intact",
            );

            // 1b) Double-dot-prefixed filename and nested directory inside mock repo (direct and via junction) must be rejected untouched with zero unlink attempts.
            const doubleDotFile = NodePath.join(mockRepo, "..local-input");
            const doubleDotDir = NodePath.join(mockRepo, "..local-dir");
            const doubleDotNestedFile = NodePath.join(doubleDotDir, "key.txt");
            yield* Effect.promise(() => NodeFSP.mkdir(doubleDotDir, { recursive: true }));
            yield* Effect.promise(() =>
              NodeFSP.writeFile(doubleDotFile, repoFileContent, { mode: 0o600 }),
            );
            yield* Effect.promise(() =>
              NodeFSP.writeFile(doubleDotNestedFile, repoFileContent, { mode: 0o600 }),
            );
            let attemptedUnlinks = 0;
            const doubleDotCases: ReadonlyArray<readonly [string, string]> = [
              [doubleDotFile, doubleDotFile],
              [doubleDotNestedFile, doubleDotNestedFile],
              [NodePath.join(junctionPath, "..local-input"), doubleDotFile],
            ];
            for (const [candidatePath, backingPath] of doubleDotCases) {
              const res = yield* Effect.promise(() =>
                runVerifyOpenAICli({
                  env: {
                    [LIVE_VERIFY_OPT_IN_ENV]: "1",
                    [LIVE_VERIFY_KEY_FILE_ENV]: candidatePath,
                  },
                  argv: [],
                  projectRoot: mockRepo,
                  tempBaseDir,
                  writeLine: () => undefined,
                  fixtureTransport: countingTransport,
                  fixedMarkerHex: SYNTHETIC_MARKER,
                  unlinkKeyFile: async () => {
                    attemptedUnlinks += 1;
                    throw new Error("unlink must never be attempted for files inside project");
                  },
                }),
              );
              assert.strictEqual(res.exitCode, 1);
              assert.strictEqual(
                res.summary.outcome === "failed" ? res.summary.reasonCode : "",
                "key_file_inside_project",
              );
              assert.strictEqual(
                yield* Effect.promise(() => NodeFSP.readFile(backingPath, "utf8")),
                repoFileContent,
                "rejected double-dot path inside project must remain untouched",
              );
            }
            assert.strictEqual(attemptedUnlinks, 0);

            // 2) Invalid sizes (0B and >4096B) rejected untouched.
            const emptyFile = NodePath.join(outsideDir, "empty.txt");
            const oversizedFile = NodePath.join(outsideDir, "oversized.txt");
            const oversizedContent = `${SYNTHETIC_KEY}${"a".repeat(5000)}`;
            yield* Effect.promise(() => NodeFSP.writeFile(emptyFile, "", { mode: 0o600 }));
            yield* Effect.promise(() =>
              NodeFSP.writeFile(oversizedFile, oversizedContent, { mode: 0o600 }),
            );

            for (const filePath of [emptyFile, oversizedFile]) {
              const res = yield* Effect.promise(() =>
                runVerifyOpenAICli({
                  env: {
                    [LIVE_VERIFY_OPT_IN_ENV]: "1",
                    [LIVE_VERIFY_KEY_FILE_ENV]: filePath,
                  },
                  argv: [],
                  projectRoot: mockRepo,
                  tempBaseDir,
                  writeLine: () => undefined,
                  fixtureTransport: countingTransport,
                  fixedMarkerHex: SYNTHETIC_MARKER,
                }),
              );
              assert.strictEqual(res.exitCode, 1);
              assert.strictEqual(
                res.summary.outcome === "failed" ? res.summary.reasonCode : "",
                "key_file_invalid_size",
              );
            }
            assert.strictEqual(
              yield* Effect.promise(() => NodeFSP.readFile(emptyFile, "utf8")),
              "",
            );
            assert.strictEqual(
              yield* Effect.promise(() => NodeFSP.readFile(oversizedFile, "utf8")),
              oversizedContent,
            );

            // 3) Invalid content (non-sk prose, .env assignment, admin key, multiline) rejected untouched.
            const invalidCases: ReadonlyArray<readonly [string, string]> = [
              ["prose.txt", "this-is-not-an-openai-secret-key-at-all\n"],
              ["dotenv.txt", `OPENAI_API_KEY=${SYNTHETIC_KEY}\n`],
              ["admin.txt", "sk-admin-0123456789abcdef0123456789abcdef\n"],
              ["multiline.txt", `${SYNTHETIC_KEY}\nsecond-line\n`],
            ];
            for (const [name, content] of invalidCases) {
              const filePath = NodePath.join(outsideDir, name);
              yield* Effect.promise(() => NodeFSP.writeFile(filePath, content, { mode: 0o600 }));
              const res = yield* Effect.promise(() =>
                runVerifyOpenAICli({
                  env: {
                    [LIVE_VERIFY_OPT_IN_ENV]: "1",
                    [LIVE_VERIFY_KEY_FILE_ENV]: filePath,
                  },
                  argv: [],
                  projectRoot: mockRepo,
                  tempBaseDir,
                  writeLine: () => undefined,
                  fixtureTransport: countingTransport,
                  fixedMarkerHex: SYNTHETIC_MARKER,
                }),
              );
              assert.strictEqual(res.exitCode, 1, `expected failure for ${name}`);
              assert.strictEqual(
                res.summary.outcome === "failed" ? res.summary.reasonCode : "",
                "invalid_api_key_format",
                `expected invalid_api_key_format for ${name}`,
              );
              assert.strictEqual(
                yield* Effect.promise(() => NodeFSP.readFile(filePath, "utf8")),
                content,
                `rejected file ${name} must remain untouched`,
              );
            }

            // 4) Hardlinked file rejected untouched on both links.
            const hardlinkOriginal = NodePath.join(outsideDir, "hardlink-orig.txt");
            const hardlinkAlias = NodePath.join(outsideDir, "hardlink-alias.txt");
            yield* Effect.promise(() =>
              NodeFSP.writeFile(hardlinkOriginal, `${SYNTHETIC_KEY}\n`, { mode: 0o600 }),
            );
            yield* Effect.promise(() => NodeFSP.link(hardlinkOriginal, hardlinkAlias));

            const hardlinkRes = yield* Effect.promise(() =>
              runVerifyOpenAICli({
                env: {
                  [LIVE_VERIFY_OPT_IN_ENV]: "1",
                  [LIVE_VERIFY_KEY_FILE_ENV]: hardlinkAlias,
                },
                argv: [],
                projectRoot: mockRepo,
                tempBaseDir,
                writeLine: () => undefined,
                fixtureTransport: countingTransport,
                fixedMarkerHex: SYNTHETIC_MARKER,
              }),
            );
            assert.strictEqual(hardlinkRes.exitCode, 1);
            assert.strictEqual(
              hardlinkRes.summary.outcome === "failed" ? hardlinkRes.summary.reasonCode : "",
              "key_file_hardlink_rejected",
            );
            assert.strictEqual(
              yield* Effect.promise(() => NodeFSP.readFile(hardlinkOriginal, "utf8")),
              `${SYNTHETIC_KEY}\n`,
            );
            assert.strictEqual(
              yield* Effect.promise(() => NodeFSP.readFile(hardlinkAlias, "utf8")),
              `${SYNTHETIC_KEY}\n`,
            );

            // 5) Broad permissions rejected untouched (native POSIX where supported + simulated POSIX mode check).
            const broadFile = NodePath.join(outsideDir, "broad-perms.txt");
            yield* Effect.promise(() =>
              NodeFSP.writeFile(broadFile, `${SYNTHETIC_KEY}\n`, { mode: 0o644 }),
            );
            if (hostPlatform !== "win32") {
              yield* Effect.promise(() => NodeFSP.chmod(broadFile, 0o644));
            }
            const broadRes = yield* Effect.promise(() =>
              runVerifyOpenAICli({
                env: {
                  [LIVE_VERIFY_OPT_IN_ENV]: "1",
                  [LIVE_VERIFY_KEY_FILE_ENV]: broadFile,
                },
                argv: [],
                projectRoot: mockRepo,
                tempBaseDir,
                platform: hostPlatform === "win32" ? "linux" : hostPlatform,
                writeLine: () => undefined,
                fixtureTransport: countingTransport,
                fixedMarkerHex: SYNTHETIC_MARKER,
              }),
            );
            assert.strictEqual(broadRes.exitCode, 1);
            assert.strictEqual(
              broadRes.summary.outcome === "failed" ? broadRes.summary.reasonCode : "",
              "key_file_permissions_too_broad",
            );
            assert.strictEqual(
              yield* Effect.promise(() => NodeFSP.readFile(broadFile, "utf8")),
              `${SYNTHETIC_KEY}\n`,
            );

            // 6) Unreadable / missing path rejected with zero dispatch.
            const missingRes = yield* Effect.promise(() =>
              runVerifyOpenAICli({
                env: {
                  [LIVE_VERIFY_OPT_IN_ENV]: "1",
                  [LIVE_VERIFY_KEY_FILE_ENV]: NodePath.join(outsideDir, "does-not-exist.txt"),
                },
                argv: [],
                projectRoot: mockRepo,
                tempBaseDir,
                writeLine: () => undefined,
                fixtureTransport: countingTransport,
                fixedMarkerHex: SYNTHETIC_MARKER,
              }),
            );
            assert.strictEqual(missingRes.exitCode, 1);
            assert.strictEqual(
              missingRes.summary.outcome === "failed" ? missingRes.summary.reasonCode : "",
              "key_file_unreadable",
            );

            // 7) Real repository resolution from script works even when cwd is a subdirectory.
            const defaultRepoRoot = resolveDefaultRepositoryRoot();
            const rootPackageJson = NodePath.join(defaultRepoRoot, "package.json");
            const originalPkgText = yield* Effect.promise(() =>
              NodeFSP.readFile(rootPackageJson, "utf8"),
            );
            const previousCwd = process.cwd();
            try {
              process.chdir(NodePath.join(defaultRepoRoot, "apps", "server"));
              const subCwdRes = yield* Effect.promise(() =>
                runVerifyOpenAICli({
                  env: {
                    [LIVE_VERIFY_OPT_IN_ENV]: "1",
                    [LIVE_VERIFY_KEY_FILE_ENV]: rootPackageJson,
                  },
                  argv: [],
                  tempBaseDir,
                  writeLine: () => undefined,
                  fixtureTransport: countingTransport,
                  fixedMarkerHex: SYNTHETIC_MARKER,
                }),
              );
              assert.strictEqual(subCwdRes.exitCode, 1);
              assert.strictEqual(
                subCwdRes.summary.outcome === "failed" ? subCwdRes.summary.reasonCode : "",
                "key_file_inside_project",
              );
            } finally {
              process.chdir(previousCwd);
            }
            assert.strictEqual(
              yield* Effect.promise(() => NodeFSP.readFile(rootPackageJson, "utf8")),
              originalPkgText,
            );

            // 8) Unlink failure on a verified key file aborts before any network dispatch.
            const unlinkFailFile = NodePath.join(outsideDir, "sec-9a8b7c6d5e4f");
            yield* Effect.promise(() =>
              NodeFSP.writeFile(unlinkFailFile, SYNTHETIC_KEY, { mode: 0o600 }),
            );
            const unlinkFailRes = yield* Effect.promise(() =>
              runVerifyOpenAICli({
                env: {
                  [LIVE_VERIFY_OPT_IN_ENV]: "1",
                  [LIVE_VERIFY_KEY_FILE_ENV]: unlinkFailFile,
                },
                argv: [],
                projectRoot: mockRepo,
                tempBaseDir,
                writeLine: () => undefined,
                fixtureTransport: countingTransport,
                fixedMarkerHex: SYNTHETIC_MARKER,
                unlinkKeyFile: async () => {
                  throw new Error("EPERM simulated unlink failure");
                },
              }),
            );
            assert.strictEqual(unlinkFailRes.exitCode, 1);
            assert.strictEqual(
              unlinkFailRes.summary.outcome === "failed" ? unlinkFailRes.summary.reasonCode : "",
              "key_file_unlink_failed",
            );

            assert.strictEqual(fetchCalls, 0);
            assert.deepStrictEqual(yield* Effect.promise(() => NodeFSP.readdir(tempBaseDir)), []);
          } finally {
            yield* Effect.promise(() => NodeFSP.unlink(junctionPath).catch(() => undefined));
            yield* Effect.promise(() =>
              NodeFSP.rm(outerTemp, { recursive: true, force: true }).catch(() => undefined),
            );
          }
        }),
      ),
  );

  it.live(
    "strictly matches gpt-6-luna, rejects invalid aggregate caps, and allowlists classifyReadProofError outputs",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          // 1) Prefix model variants must be rejected before MCP read or Step 2.
          for (const badModel of [
            "gpt-6-luna-pro",
            "gpt-6-luna2",
            "gpt-6-luna-2026-08-14-pro",
            "gpt-6-luna-9999-99-99",
          ]) {
            const prefixFixture = yield* makeOpenAIResponsesFixture({
              models: [{ id: READ_PROOF_MODEL_ID }],
              inputTokens: [90, 120],
              responses: [
                makeHappyStep1Response({ model: badModel }),
                makeHappyStep2Response({ model: READ_PROOF_MODEL_ID }),
              ],
            });
            const prefixClient = yield* createOpenAIClient({
              apiKey: SYNTHETIC_KEY,
              target: {},
            }).pipe(Effect.provideService(OpenAISdkTestTransport, prefixFixture.transport));
            let mcpReadCalled = false;
            const prefixExit = yield* Effect.exit(
              runOpenAIReadProof({
                client: prefixClient,
                accounting: makeRolloverDelegateAccounting().service,
                readMarker: () => {
                  mcpReadCalled = true;
                  return Effect.succeed(`proof.txt L1-1/1 (text, 33B)\n1| ${SYNTHETIC_MARKER}`);
                },
                expectedMarker: SYNTHETIC_MARKER,
              }),
            );
            assert.isTrue(Exit.isFailure(prefixExit), `${badModel} must be rejected`);
            if (Exit.isFailure(prefixExit)) {
              const err = Cause.findErrorOption(prefixExit.cause);
              assert.strictEqual(err._tag, "Some");
              if (err._tag === "Some") {
                assert.strictEqual(
                  classifyReadProofError(err.value).reasonCode,
                  "unexpected_response_model",
                );
              }
            }
            assert.isFalse(mcpReadCalled, `${badModel} must fail before MCP read`);
            assert.strictEqual(
              prefixFixture.requests.filter((r) => r.path === "/v1/responses").length,
              1,
            );
          }

          // Documented dated snapshot gpt-6-luna-YYYY-MM-DD is accepted.
          const datedFixture = yield* makeOpenAIResponsesFixture({
            models: [{ id: READ_PROOF_MODEL_ID }],
            inputTokens: [90, 120],
            responses: [
              makeHappyStep1Response({ model: "gpt-6-luna-2026-08-14" }),
              makeHappyStep2Response({ model: "gpt-6-luna-2026-08-14" }),
            ],
          });
          const datedClient = yield* createOpenAIClient({
            apiKey: SYNTHETIC_KEY,
            target: {},
          }).pipe(Effect.provideService(OpenAISdkTestTransport, datedFixture.transport));
          const datedResult = yield* runOpenAIReadProof({
            client: datedClient,
            accounting: makeRolloverDelegateAccounting().service,
            readMarker: () =>
              Effect.succeed(`proof.txt L1-1/1 (text, 33B)\n1| ${SYNTHETIC_MARKER}`),
            expectedMarker: SYNTHETIC_MARKER,
          });
          assert.strictEqual(datedResult.outcome, "passed");

          // 2) Invalid aggregate cap values rejected; upper bound 50,000 and 2 generations remain immutable.
          for (const badCap of [
            Number.NaN,
            Number.POSITIVE_INFINITY,
            Number.NEGATIVE_INFINITY,
            -1,
            0,
            12.5,
          ]) {
            const capExit = yield* Effect.exit(
              Effect.try({
                try: () =>
                  makeBoundedReadProofAccounting(makeRolloverDelegateAccounting().service, {
                    aggregateCapMicroUsd: badCap,
                  }),
                catch: classifyReadProofError,
              }),
            );
            assert.isTrue(
              Exit.isFailure(capExit),
              `expected aggregateCapMicroUsd=${String(badCap)} to fail`,
            );
            if (Exit.isFailure(capExit)) {
              const err = Cause.findErrorOption(capExit.cause);
              assert.strictEqual(err._tag, "Some");
              if (err._tag === "Some") {
                assert.strictEqual(err.value.reasonCode, "invalid_aggregate_cap");
              }
            }

            const runExit = yield* Effect.exit(
              runOpenAIReadProof({
                client: datedClient,
                accounting: makeRolloverDelegateAccounting().service,
                readMarker: () =>
                  Effect.succeed(`proof.txt L1-1/1 (text, 33B)\n1| ${SYNTHETIC_MARKER}`),
                expectedMarker: SYNTHETIC_MARKER,
                aggregateCapMicroUsd: badCap,
              }),
            );
            assert.isTrue(Exit.isFailure(runExit));
            if (Exit.isFailure(runExit)) {
              const err = Cause.findErrorOption(runExit.cause);
              assert.strictEqual(err._tag, "Some");
              if (err._tag === "Some") {
                assert.strictEqual(
                  classifyReadProofError(err.value).reasonCode,
                  "invalid_aggregate_cap",
                );
              }
            }
          }

          const clamped = makeBoundedReadProofAccounting(makeRolloverDelegateAccounting().service, {
            aggregateCapMicroUsd: 999_999,
            maxAttempts: 10,
          });
          assert.strictEqual(clamped.tracker.aggregateCapMicroUsd, 50_000);
          yield* clamped.tracker.debitConservativeAttempt();
          yield* clamped.tracker.debitConservativeAttempt();
          assert.isTrue(
            Exit.isFailure(yield* Effect.exit(clamped.tracker.debitConservativeAttempt())),
          );

          // 3) classifyReadProofError must emit only allowlisted reason codes and fixed messages.
          const leakyTagged = classifyReadProofError({
            _tag: `LeakyError_${SYNTHETIC_KEY}`,
            code: `secret_code_${SYNTHETIC_MARKER}`,
          });
          assert.strictEqual(leakyTagged.reasonCode, "unexpected_error");
          assert.strictEqual(leakyTagged.message, "Read proof failed with an unexpected error.");
          assert.notInclude(leakyTagged.reasonCode, SYNTHETIC_KEY);
          assert.notInclude(leakyTagged.reasonCode, SYNTHETIC_MARKER);

          const unallowlistedGuard = classifyReadProofError(
            new OpenAIReadProofGuardError({
              reasonCode: `custom_secret_${SYNTHETIC_KEY}`,
              detail: `leaked detail ${SYNTHETIC_KEY}`,
            }),
          );
          assert.strictEqual(unallowlistedGuard.reasonCode, "unexpected_error");
          assert.notInclude(unallowlistedGuard.message, SYNTHETIC_KEY);

          const allowlistedGuardWithCustomDetail = classifyReadProofError(
            new OpenAIReadProofGuardError({
              reasonCode: "key_file_inside_project",
              detail: `must not echo ${SYNTHETIC_KEY}`,
            }),
          );
          assert.strictEqual(
            allowlistedGuardWithCustomDetail.reasonCode,
            "key_file_inside_project",
          );
          assert.notInclude(allowlistedGuardWithCustomDetail.message, SYNTHETIC_KEY);
        }),
      ),
  );

  it.live(
    "verifies live-shaped HTTPS guarded fetch route offline with actual SDK headers, unlinks verified one-use file before network, and aborts cleanly on SIGINT/SIGTERM",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const outerTemp = yield* Effect.promise(() =>
            NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "ec-openai-live-shape-")),
          );
          const mockRepo = NodePath.join(outerTemp, "mock-repo");
          const outsideDir = NodePath.join(outerTemp, "outside");
          const tempBaseDir = NodePath.join(outerTemp, "work");

          try {
            yield* Effect.promise(() => NodeFSP.mkdir(mockRepo, { recursive: true }));
            yield* Effect.promise(() => NodeFSP.mkdir(outsideDir, { recursive: true }));
            yield* Effect.promise(() => NodeFSP.mkdir(tempBaseDir, { recursive: true }));

            // 1) Offline live-shaped https://api.openai.com/v1 stub inspecting real SDK headers + redirect:error + unlink-before-network.
            // Use an arbitrary non-invented temporary filename like request_secret(delivery: file).
            const keyFile = NodePath.join(outsideDir, "a1b2c3d4e5f60718293a4b5c");
            yield* Effect.promise(() => NodeFSP.writeFile(keyFile, SYNTHETIC_KEY, { mode: 0o600 }));

            const observed: Array<{
              readonly url: string;
              readonly method: string;
              readonly redirect: string | undefined;
              readonly headers: Record<string, string>;
              readonly keyFileExistedAtRequest: boolean;
            }> = [];

            const liveShapedResponses: ReadonlyArray<() => Response> = [
              () =>
                new Response(
                  JSON.stringify({
                    object: "list",
                    has_more: false,
                    data: [{ id: READ_PROOF_MODEL_ID, created: 1_750_000_000, owned_by: "openai" }],
                  }),
                  { status: 200, headers: { "content-type": "application/json" } },
                ),
              () =>
                new Response(
                  JSON.stringify({ object: "response.input_tokens", input_tokens: 96 }),
                  {
                    status: 200,
                    headers: { "content-type": "application/json" },
                  },
                ),
              () =>
                new Response(JSON.stringify((makeHappyStep1Response() as { body: unknown }).body), {
                  status: 200,
                  headers: { "content-type": "application/json" },
                }),
              () =>
                new Response(
                  JSON.stringify({ object: "response.input_tokens", input_tokens: 140 }),
                  { status: 200, headers: { "content-type": "application/json" } },
                ),
              () =>
                new Response(JSON.stringify((makeHappyStep2Response() as { body: unknown }).body), {
                  status: 200,
                  headers: { "content-type": "application/json" },
                }),
            ];

            const offlineLiveStubFetch: typeof globalThis.fetch = async (input, init) => {
              const url =
                typeof input === "string"
                  ? input
                  : input instanceof URL
                    ? input.toString()
                    : input.url;
              const headersObj: Record<string, string> = {};
              const headers = new Headers(
                init?.headers ?? (input instanceof Request ? input.headers : undefined),
              );
              for (const [k, v] of headers.entries()) {
                headersObj[k.toLowerCase()] = v;
              }
              const keyFileExistedAtRequest = await NodeFSP.access(keyFile).then(
                () => true,
                () => false,
              );
              const idx = observed.length;
              observed.push({
                url,
                method: (init?.method ?? "GET").toUpperCase(),
                redirect: init?.redirect,
                headers: headersObj,
                keyFileExistedAtRequest,
              });
              const makeResponse = liveShapedResponses[idx];
              if (!makeResponse) {
                throw new Error(`unexpected request #${idx + 1} to ${url}`);
              }
              return makeResponse();
            };

            const lines: Array<string> = [];
            const liveShapeResult = yield* Effect.promise(() =>
              runVerifyOpenAICli({
                env: {
                  [LIVE_VERIFY_OPT_IN_ENV]: "1",
                  [LIVE_VERIFY_KEY_FILE_ENV]: keyFile,
                  [LIVE_VERIFY_ORG_ID_ENV]: "org_offline_check",
                  [LIVE_VERIFY_PROJECT_ID_ENV]: "proj_offline_check",
                },
                argv: [],
                projectRoot: mockRepo,
                tempBaseDir,
                writeLine: (line) => lines.push(line),
                fixtureTransport: {
                  baseURL: OPENAI_API_BASE_URL,
                  fetch: offlineLiveStubFetch,
                },
                fixedMarkerHex: SYNTHETIC_MARKER,
              }),
            );
            assert.strictEqual(
              liveShapeResult.exitCode,
              0,
              JSON.stringify(liveShapeResult.summary),
            );
            assert.strictEqual(liveShapeResult.summary.outcome, "passed");
            assert.strictEqual(observed.length, 5);
            for (const req of observed) {
              assert.isTrue(req.url.startsWith("https://api.openai.com/v1/"), req.url);
              assert.strictEqual(req.redirect, "error");
              assert.strictEqual(req.headers["authorization"], `Bearer ${SYNTHETIC_KEY}`);
              assert.strictEqual(req.headers["openai-organization"], "org_offline_check");
              assert.strictEqual(req.headers["openai-project"], "proj_offline_check");
              assert.isString(req.headers["user-agent"]);
              assert.isFalse(
                req.keyFileExistedAtRequest,
                "verified one-use key file must be unlinked before the first network request",
              );
            }
            assert.deepStrictEqual(yield* Effect.promise(() => NodeFSP.readdir(tempBaseDir)), []);

            // 2) Live-shaped fetch guard rejects bad origin, unexpected header, header mismatch, and redirects.
            const unsafeOriginExit = yield* Effect.exit(
              Effect.try({
                try: () =>
                  makeGuardedReadProofFetch({
                    baseFetch: offlineLiveStubFetch,
                    allowedOrigin: "http://api.openai.com",
                    requireHttps: true,
                    expectedStep1Params: buildReadProofStep1Params(),
                  }),
                catch: classifyReadProofError,
              }),
            );
            assert.isTrue(Exit.isFailure(unsafeOriginExit));
            if (Exit.isFailure(unsafeOriginExit)) {
              const err = Cause.findErrorOption(unsafeOriginExit.cause);
              assert.strictEqual(err._tag, "Some");
              if (err._tag === "Some") {
                assert.strictEqual(err.value.reasonCode, "unsafe_live_origin");
              }
            }

            let stubHits = 0;
            const strictGuarded = makeGuardedReadProofFetch({
              baseFetch: async () => {
                stubHits += 1;
                return new Response(null, {
                  status: 302,
                  headers: { location: "https://example.invalid/" },
                });
              },
              allowedOrigin: "https://api.openai.com",
              requireHttps: true,
              expectedStep1Params: buildReadProofStep1Params(),
              expectedTarget: {
                organizationId: "org_offline_check",
                projectId: "proj_offline_check",
              },
            });
            const assertGuardedRejection = async (
              url: string,
              init: RequestInit,
              expectedCode: string,
            ) => {
              let code = "";
              try {
                await strictGuarded.fetch(url, init);
              } catch (error) {
                code = classifyReadProofError(error).reasonCode;
              }
              assert.strictEqual(code, expectedCode);
            };
            yield* Effect.promise(() =>
              assertGuardedRejection(
                "http://api.openai.com/v1/models",
                {
                  method: "GET",
                  headers: {
                    authorization: `Bearer ${SYNTHETIC_KEY}`,
                    "openai-organization": "org_offline_check",
                    "openai-project": "proj_offline_check",
                  },
                },
                "non_https_destination",
              ),
            );
            yield* Effect.promise(() =>
              assertGuardedRejection(
                "https://api.openai.com/v1/models",
                {
                  method: "GET",
                  headers: {
                    authorization: `Bearer ${SYNTHETIC_KEY}`,
                    "openai-organization": "org_offline_check",
                    "openai-project": "proj_offline_check",
                    "x-custom-forbidden": "1",
                  },
                },
                "unexpected_header",
              ),
            );
            yield* Effect.promise(() =>
              assertGuardedRejection(
                "https://api.openai.com/v1/models",
                {
                  method: "GET",
                  headers: {
                    authorization: `Bearer ${SYNTHETIC_KEY}`,
                    "openai-organization": "org_wrong",
                    "openai-project": "proj_offline_check",
                  },
                },
                "target_header_mismatch",
              ),
            );
            assert.strictEqual(stubHits, 0);
            yield* Effect.promise(() =>
              assertGuardedRejection(
                "https://api.openai.com/v1/models",
                {
                  method: "GET",
                  headers: {
                    authorization: `Bearer ${SYNTHETIC_KEY}`,
                    "openai-organization": "org_offline_check",
                    "openai-project": "proj_offline_check",
                  },
                },
                "redirect_rejected",
              ),
            );
            assert.strictEqual(stubHits, 1);

            // 2b) Live-shaped 500 upstream error must perform zero retries (maxRetries: 0).
            const retryKeyFile = NodePath.join(outsideDir, "no-retry-key");
            yield* Effect.promise(() =>
              NodeFSP.writeFile(retryKeyFile, `${SYNTHETIC_KEY}\n`, { mode: 0o600 }),
            );
            let liveResponsesCalls = 0;
            const live500StubFetch: typeof globalThis.fetch = async (input) => {
              const url =
                typeof input === "string"
                  ? input
                  : input instanceof URL
                    ? input.toString()
                    : input.url;
              if (url.endsWith("/v1/models")) {
                return new Response(
                  JSON.stringify({
                    object: "list",
                    has_more: false,
                    data: [{ id: READ_PROOF_MODEL_ID, created: 1, owned_by: "openai" }],
                  }),
                  { status: 200, headers: { "content-type": "application/json" } },
                );
              }
              if (url.endsWith("/v1/responses/input_tokens")) {
                return new Response(
                  JSON.stringify({ object: "response.input_tokens", input_tokens: 96 }),
                  { status: 200, headers: { "content-type": "application/json" } },
                );
              }
              liveResponsesCalls += 1;
              return new Response("upstream error", {
                status: 500,
                headers: { "content-type": "text/plain" },
              });
            };
            const live500Res = yield* Effect.promise(() =>
              runVerifyOpenAICli({
                env: {
                  [LIVE_VERIFY_OPT_IN_ENV]: "1",
                  [LIVE_VERIFY_KEY_FILE_ENV]: retryKeyFile,
                },
                argv: [],
                projectRoot: mockRepo,
                tempBaseDir,
                writeLine: () => undefined,
                fixtureTransport: {
                  baseURL: OPENAI_API_BASE_URL,
                  fetch: live500StubFetch,
                },
                fixedMarkerHex: SYNTHETIC_MARKER,
              }),
            );
            assert.strictEqual(live500Res.exitCode, 1);
            assert.strictEqual(liveResponsesCalls, 1);
            assert.deepStrictEqual(yield* Effect.promise(() => NodeFSP.readdir(tempBaseDir)), []);

            // 3) SIGINT and SIGTERM abort the active proof, prevent subsequent calls, clean state, and preserve nonzero exit.
            for (const [signalName, expectedExit] of [
              ["SIGINT", 130],
              ["SIGTERM", 143],
            ] as const) {
              const sigKeyFile = NodePath.join(outsideDir, `sig-${signalName.toLowerCase()}-key`);
              yield* Effect.promise(() =>
                NodeFSP.writeFile(sigKeyFile, `${SYNTHETIC_KEY}\n`, { mode: 0o600 }),
              );
              const {
                result: sigResult,
                callsDuringSignal,
                abortedInFlight,
              } = yield* Effect.promise(() =>
                runSignalAbortScenario({
                  signalName,
                  sigKeyFile,
                  mockRepo,
                  tempBaseDir,
                }),
              );
              assert.strictEqual(sigResult.exitCode, expectedExit);
              assert.strictEqual(sigResult.summary.outcome, "failed");
              if (sigResult.summary.outcome === "failed") {
                assert.strictEqual(sigResult.summary.reasonCode, "interrupted");
              }
              assert.isTrue(abortedInFlight);
              // Stopped during step 1 token count (request 2); zero paid /v1/responses calls occurred.
              assert.strictEqual(callsDuringSignal, 2);
              assert.deepStrictEqual(yield* Effect.promise(() => NodeFSP.readdir(tempBaseDir)), []);
            }
          } finally {
            yield* Effect.promise(() =>
              NodeFSP.rm(outerTemp, { recursive: true, force: true }).catch(() => undefined),
            );
          }
        }),
      ),
  );

  it.live(
    "supports explicit EC_OPENAI_VERIFY_MAX_USD=1 and =10 opt-in alongside $0.05 default, preserves stricter caller bounds, and refuses unsupported cap env values before consuming the key file",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          // 1) Pure cap resolver and nonresetting accounting bounds.
          assert.strictEqual(READ_PROOF_USD10_AGGREGATE_CAP_MICRO_USD, 10_000_000);
          assert.strictEqual(resolveReadProofAggregateCapMicroUsd(), 50_000);
          assert.strictEqual(
            resolveReadProofAggregateCapMicroUsd({ allowUsd1AggregateCap: true }),
            READ_PROOF_USD1_AGGREGATE_CAP_MICRO_USD,
          );
          assert.strictEqual(
            resolveReadProofAggregateCapMicroUsd({ allowUsd10AggregateCap: true }),
            READ_PROOF_USD10_AGGREGATE_CAP_MICRO_USD,
          );
          assert.strictEqual(
            resolveReadProofAggregateCapMicroUsd({
              allowUsd1AggregateCap: true,
              aggregateCapMicroUsd: 12_000,
            }),
            12_000,
          );
          assert.strictEqual(
            resolveReadProofAggregateCapMicroUsd({
              allowUsd1AggregateCap: true,
              aggregateCapMicroUsd: 2_500_000,
            }),
            READ_PROOF_USD1_AGGREGATE_CAP_MICRO_USD,
          );
          assert.strictEqual(
            resolveReadProofAggregateCapMicroUsd({
              allowUsd1AggregateCap: false,
              aggregateCapMicroUsd: READ_PROOF_USD1_AGGREGATE_CAP_MICRO_USD,
            }),
            READ_PROOF_AGGREGATE_CAP_MICRO_USD,
          );
          assert.strictEqual(
            resolveReadProofAggregateCapMicroUsd({
              allowUsd10AggregateCap: true,
              aggregateCapMicroUsd: 2_500_000,
            }),
            2_500_000,
          );
          assert.strictEqual(
            resolveReadProofAggregateCapMicroUsd({
              allowUsd10AggregateCap: true,
              aggregateCapMicroUsd: 25_000_000,
            }),
            READ_PROOF_USD10_AGGREGATE_CAP_MICRO_USD,
          );
          assert.strictEqual(
            resolveReadProofAggregateCapMicroUsd({
              allowUsd1AggregateCap: true,
              aggregateCapMicroUsd: READ_PROOF_USD10_AGGREGATE_CAP_MICRO_USD,
            }),
            READ_PROOF_USD1_AGGREGATE_CAP_MICRO_USD,
          );
          assert.strictEqual(
            resolveReadProofAggregateCapMicroUsd({
              allowUsd10AggregateCap: false,
              aggregateCapMicroUsd: READ_PROOF_USD10_AGGREGATE_CAP_MICRO_USD,
            }),
            READ_PROOF_AGGREGATE_CAP_MICRO_USD,
          );
          assert.throws(() =>
            resolveReadProofAggregateCapMicroUsd({
              allowUsd1AggregateCap: true,
              allowUsd10AggregateCap: true,
            }),
          );

          const usd1Bounded = makeBoundedReadProofAccounting(
            makeRolloverDelegateAccounting().service,
            { allowUsd1AggregateCap: true },
          );
          assert.strictEqual(
            usd1Bounded.tracker.aggregateCapMicroUsd,
            READ_PROOF_USD1_AGGREGATE_CAP_MICRO_USD,
          );
          // Still strictly capped at 2 generations even under the $1 opt-in ceiling.
          yield* usd1Bounded.tracker.debitConservativeAttempt();
          yield* usd1Bounded.tracker.debitConservativeAttempt();
          assert.isTrue(
            Exit.isFailure(yield* Effect.exit(usd1Bounded.tracker.debitConservativeAttempt())),
          );

          const usd10Bounded = makeBoundedReadProofAccounting(
            makeRolloverDelegateAccounting().service,
            { allowUsd10AggregateCap: true },
          );
          assert.strictEqual(
            usd10Bounded.tracker.aggregateCapMicroUsd,
            READ_PROOF_USD10_AGGREGATE_CAP_MICRO_USD,
          );
          // Still strictly capped at 2 generations and conservative debit even under the $10 opt-in ceiling.
          yield* usd10Bounded.tracker.debitConservativeAttempt();
          yield* usd10Bounded.tracker.debitConservativeAttempt();
          assert.strictEqual(
            usd10Bounded.tracker.conservativeDebitedMicroUsd(),
            READ_PROOF_CONSERVATIVE_DEBIT_PER_ATTEMPT_MICRO_USD * 2,
          );
          assert.isTrue(
            Exit.isFailure(yield* Effect.exit(usd10Bounded.tracker.debitConservativeAttempt())),
          );

          const outerTemp = yield* Effect.promise(() =>
            NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "ec-openai-max-usd-")),
          );
          const mockRepo = NodePath.join(outerTemp, "mock-repo");
          const outsideDir = NodePath.join(outerTemp, "outside");
          const tempBaseDir = NodePath.join(outerTemp, "work");

          try {
            yield* Effect.promise(() => NodeFSP.mkdir(mockRepo, { recursive: true }));
            yield* Effect.promise(() => NodeFSP.mkdir(outsideDir, { recursive: true }));
            yield* Effect.promise(() => NodeFSP.mkdir(tempBaseDir, { recursive: true }));

            const runRoundtripWithEnv = async (input: {
              readonly label: string;
              readonly maxUsdEnv?: string | undefined;
              readonly aggregateCapMicroUsd?: number | undefined;
            }) => {
              const keyFile = NodePath.join(outsideDir, `key-${input.label}.txt`);
              await NodeFSP.writeFile(keyFile, `${SYNTHETIC_KEY}\n`, { mode: 0o600 });
              const seenHeaders: Array<Record<string, string>> = [];
              const seenBodies: Array<unknown> = [];
              const stepResponses: ReadonlyArray<() => Response> = [
                () =>
                  new Response(
                    JSON.stringify({
                      object: "list",
                      has_more: false,
                      data: [
                        { id: READ_PROOF_MODEL_ID, created: 1_750_000_000, owned_by: "openai" },
                      ],
                    }),
                    { status: 200, headers: { "content-type": "application/json" } },
                  ),
                () =>
                  new Response(
                    JSON.stringify({ object: "response.input_tokens", input_tokens: 96 }),
                    { status: 200, headers: { "content-type": "application/json" } },
                  ),
                () =>
                  new Response(
                    JSON.stringify((makeHappyStep1Response() as { body: unknown }).body),
                    { status: 200, headers: { "content-type": "application/json" } },
                  ),
                () =>
                  new Response(
                    JSON.stringify({ object: "response.input_tokens", input_tokens: 140 }),
                    { status: 200, headers: { "content-type": "application/json" } },
                  ),
                () =>
                  new Response(
                    JSON.stringify((makeHappyStep2Response() as { body: unknown }).body),
                    { status: 200, headers: { "content-type": "application/json" } },
                  ),
              ];
              const stubFetch: typeof globalThis.fetch = async (reqInput, init) => {
                const headers = new Headers(
                  init?.headers ?? (reqInput instanceof Request ? reqInput.headers : undefined),
                );
                const record: Record<string, string> = {};
                for (const [k, v] of headers.entries()) {
                  record[k.toLowerCase()] = v;
                }
                seenHeaders.push(record);
                seenBodies.push(typeof init?.body === "string" ? JSON.parse(init.body) : null);
                const makeResp = stepResponses[seenHeaders.length - 1];
                if (!makeResp) {
                  throw new Error(`unexpected request #${seenHeaders.length}`);
                }
                return makeResp();
              };
              const lines: Array<string> = [];
              const result = await runVerifyOpenAICli({
                env: {
                  [LIVE_VERIFY_OPT_IN_ENV]: "1",
                  [LIVE_VERIFY_KEY_FILE_ENV]: keyFile,
                  ...(input.maxUsdEnv !== undefined
                    ? { [LIVE_VERIFY_MAX_USD_ENV]: input.maxUsdEnv }
                    : {}),
                },
                argv: [],
                projectRoot: mockRepo,
                tempBaseDir,
                writeLine: (line) => lines.push(line),
                fixtureTransport: {
                  baseURL: OPENAI_API_BASE_URL,
                  fetch: stubFetch,
                },
                fixedMarkerHex: SYNTHETIC_MARKER,
                aggregateCapMicroUsd: input.aggregateCapMicroUsd,
              });
              return { result, seenHeaders, seenBodies, lines, keyFile };
            };

            // 2) Default $0.05 roundtrip with no organization/project headers.
            const defaultRun = yield* Effect.promise(() =>
              runRoundtripWithEnv({ label: "default-5c" }),
            );
            assert.strictEqual(
              defaultRun.result.exitCode,
              0,
              JSON.stringify(defaultRun.result.summary),
            );
            assert.strictEqual(defaultRun.result.summary.outcome, "passed");
            assert.isTrue("model" in defaultRun.result.summary);
            if (
              defaultRun.result.summary.outcome === "passed" &&
              "model" in defaultRun.result.summary
            ) {
              assert.strictEqual(
                defaultRun.result.summary.aggregateCapMicroUsd,
                READ_PROOF_AGGREGATE_CAP_MICRO_USD,
              );
              assert.strictEqual(defaultRun.result.summary.generationCount, 2);
              assert.strictEqual(defaultRun.result.summary.mcpReadCount, 1);
            }
            assert.strictEqual(defaultRun.seenHeaders.length, 5);
            for (const hdrs of defaultRun.seenHeaders) {
              assert.isUndefined(hdrs["openai-organization"]);
              assert.isUndefined(hdrs["openai-project"]);
            }

            // 3) Explicit EC_OPENAI_VERIFY_MAX_USD=1 roundtrip with no organization/project headers.
            const usd1Run = yield* Effect.promise(() =>
              runRoundtripWithEnv({ label: "opt-in-1usd", maxUsdEnv: "1" }),
            );
            assert.strictEqual(usd1Run.result.exitCode, 0, JSON.stringify(usd1Run.result.summary));
            assert.strictEqual(usd1Run.result.summary.outcome, "passed");
            assert.isTrue("model" in usd1Run.result.summary);
            if (usd1Run.result.summary.outcome === "passed" && "model" in usd1Run.result.summary) {
              assert.strictEqual(
                usd1Run.result.summary.aggregateCapMicroUsd,
                READ_PROOF_USD1_AGGREGATE_CAP_MICRO_USD,
              );
              assert.strictEqual(usd1Run.result.summary.generationCount, 2);
              assert.strictEqual(usd1Run.result.summary.mcpReadCount, 1);
              assert.strictEqual(
                usd1Run.result.summary.conservativeDebitedMicroUsd,
                READ_PROOF_CONSERVATIVE_DEBIT_PER_ATTEMPT_MICRO_USD * 2,
              );
            }
            assert.strictEqual(usd1Run.seenHeaders.length, 5);
            for (const hdrs of usd1Run.seenHeaders) {
              assert.isUndefined(hdrs["openai-organization"]);
              assert.isUndefined(hdrs["openai-project"]);
            }
            const step1Body = usd1Run.seenBodies[2] as Record<string, unknown>;
            const step2Body = usd1Run.seenBodies[4] as Record<string, unknown>;
            assert.strictEqual(step1Body.model, READ_PROOF_MODEL_ID);
            assert.strictEqual(step1Body.max_output_tokens, 512);
            assert.strictEqual(step2Body.model, READ_PROOF_MODEL_ID);
            assert.strictEqual(step2Body.max_output_tokens, 512);
            assert.notInclude(usd1Run.lines.join("\n"), SYNTHETIC_KEY);
            assert.notInclude(usd1Run.lines.join("\n"), SYNTHETIC_MARKER);

            // 4) Explicit EC_OPENAI_VERIFY_MAX_USD=1 still honors stricter caller aggregateCapMicroUsd.
            const stricterRun = yield* Effect.promise(() =>
              runRoundtripWithEnv({
                label: "opt-in-stricter",
                maxUsdEnv: "1",
                aggregateCapMicroUsd: 12_000,
              }),
            );
            assert.strictEqual(
              stricterRun.result.exitCode,
              0,
              JSON.stringify(stricterRun.result.summary),
            );
            assert.isTrue("model" in stricterRun.result.summary);
            if (
              stricterRun.result.summary.outcome === "passed" &&
              "model" in stricterRun.result.summary
            ) {
              assert.strictEqual(stricterRun.result.summary.aggregateCapMicroUsd, 12_000);
            }

            // 4b) Explicit EC_OPENAI_VERIFY_MAX_USD=10 roundtrip enforces 10,000,000 micro-USD
            // in both isolated ledger settings and independent aggregate guard without relaxing limits.
            const usd10Run = yield* Effect.promise(() =>
              runRoundtripWithEnv({ label: "opt-in-10usd", maxUsdEnv: "10" }),
            );
            assert.strictEqual(
              usd10Run.result.exitCode,
              0,
              JSON.stringify(usd10Run.result.summary),
            );
            assert.strictEqual(usd10Run.result.summary.outcome, "passed");
            assert.isTrue("model" in usd10Run.result.summary);
            if (
              usd10Run.result.summary.outcome === "passed" &&
              "model" in usd10Run.result.summary
            ) {
              assert.strictEqual(
                usd10Run.result.summary.aggregateCapMicroUsd,
                READ_PROOF_USD10_AGGREGATE_CAP_MICRO_USD,
              );
              assert.strictEqual(usd10Run.result.summary.generationCount, 2);
              assert.strictEqual(usd10Run.result.summary.mcpReadCount, 1);
              assert.strictEqual(
                usd10Run.result.summary.conservativeDebitedMicroUsd,
                READ_PROOF_CONSERVATIVE_DEBIT_PER_ATTEMPT_MICRO_USD * 2,
              );
            }
            assert.strictEqual(usd10Run.seenHeaders.length, 5);
            for (const hdrs of usd10Run.seenHeaders) {
              assert.isUndefined(hdrs["openai-organization"]);
              assert.isUndefined(hdrs["openai-project"]);
            }
            const usd10Step1Body = usd10Run.seenBodies[2] as Record<string, unknown>;
            const usd10Step2Body = usd10Run.seenBodies[4] as Record<string, unknown>;
            assert.strictEqual(usd10Step1Body.model, READ_PROOF_MODEL_ID);
            assert.strictEqual(usd10Step1Body.max_output_tokens, 512);
            assert.strictEqual(usd10Step2Body.model, READ_PROOF_MODEL_ID);
            assert.strictEqual(usd10Step2Body.max_output_tokens, 512);
            assert.notInclude(usd10Run.lines.join("\n"), SYNTHETIC_KEY);
            assert.notInclude(usd10Run.lines.join("\n"), SYNTHETIC_MARKER);

            // 4c) Explicit EC_OPENAI_VERIFY_MAX_USD=10 honors lower-only overrides and clamps higher ones.
            const usd10StricterRun = yield* Effect.promise(() =>
              runRoundtripWithEnv({
                label: "opt-in-10usd-stricter",
                maxUsdEnv: "10",
                aggregateCapMicroUsd: 2_500_000,
              }),
            );
            assert.strictEqual(
              usd10StricterRun.result.exitCode,
              0,
              JSON.stringify(usd10StricterRun.result.summary),
            );
            assert.isTrue("model" in usd10StricterRun.result.summary);
            if (
              usd10StricterRun.result.summary.outcome === "passed" &&
              "model" in usd10StricterRun.result.summary
            ) {
              assert.strictEqual(usd10StricterRun.result.summary.aggregateCapMicroUsd, 2_500_000);
            }
            const usd10ClampedRun = yield* Effect.promise(() =>
              runRoundtripWithEnv({
                label: "opt-in-10usd-clamped",
                maxUsdEnv: "10",
                aggregateCapMicroUsd: 25_000_000,
              }),
            );
            assert.strictEqual(
              usd10ClampedRun.result.exitCode,
              0,
              JSON.stringify(usd10ClampedRun.result.summary),
            );
            assert.isTrue("model" in usd10ClampedRun.result.summary);
            if (
              usd10ClampedRun.result.summary.outcome === "passed" &&
              "model" in usd10ClampedRun.result.summary
            ) {
              assert.strictEqual(
                usd10ClampedRun.result.summary.aggregateCapMicroUsd,
                READ_PROOF_USD10_AGGREGATE_CAP_MICRO_USD,
              );
            }

            // 5) Unsupported EC_OPENAI_VERIFY_MAX_USD values rejected BEFORE consuming the key file.
            const untouchedKeyFile = NodePath.join(outsideDir, "untouched-cap-key.txt");
            const untouchedContent = `${SYNTHETIC_KEY}\n`;
            yield* Effect.promise(() =>
              NodeFSP.writeFile(untouchedKeyFile, untouchedContent, { mode: 0o600 }),
            );
            let networkHits = 0;
            let unlinkHits = 0;
            const guardTransport: OpenAISdkTestTransport = {
              baseURL: OPENAI_API_BASE_URL,
              fetch: async () => {
                networkHits += 1;
                throw new Error("network must not be called on invalid cap env");
              },
            };
            for (const badEnvValue of [
              "",
              "0",
              "0.05",
              "0.5",
              "1.0",
              "1.00",
              " 1 ",
              "1\n",
              "2",
              "+1",
              "01",
              "9",
              "10.0",
              "10.00",
              " 10",
              "10 ",
              " 10 ",
              "10\n",
              "+10",
              "010",
              "-10",
              "$10",
              "10USD",
              "10_000_000",
              "1e1",
              "11",
              "100",
              "true",
              SYNTHETIC_KEY,
            ]) {
              const outLines: Array<string> = [];
              const res = yield* Effect.promise(() =>
                runVerifyOpenAICli({
                  env: {
                    [LIVE_VERIFY_OPT_IN_ENV]: "1",
                    [LIVE_VERIFY_KEY_FILE_ENV]: untouchedKeyFile,
                    [LIVE_VERIFY_MAX_USD_ENV]: badEnvValue,
                  },
                  argv: [],
                  projectRoot: mockRepo,
                  tempBaseDir,
                  writeLine: (line) => outLines.push(line),
                  fixtureTransport: guardTransport,
                  fixedMarkerHex: SYNTHETIC_MARKER,
                  unlinkKeyFile: async () => {
                    unlinkHits += 1;
                  },
                }),
              );
              assert.strictEqual(
                res.exitCode,
                1,
                `expected refusal for ${JSON.stringify(badEnvValue)}`,
              );
              assert.strictEqual(
                res.summary.outcome === "failed" ? res.summary.reasonCode : "",
                "invalid_max_usd_env",
              );
              const rendered = outLines.join("\n");
              assert.notInclude(rendered, SYNTHETIC_KEY);
              assert.notInclude(rendered, untouchedKeyFile);
              assert.strictEqual(
                yield* Effect.promise(() => NodeFSP.readFile(untouchedKeyFile, "utf8")),
                untouchedContent,
                `key file must remain untouched for invalid env ${JSON.stringify(badEnvValue)}`,
              );
            }

            // 6) Invalid caller aggregateCapMicroUsd also refused before consuming the key file.
            for (const maxUsdEnv of ["1", "10"] as const) {
              for (const badCap of [-1, 0, 12.5, Number.NaN, Number.POSITIVE_INFINITY]) {
                const res = yield* Effect.promise(() =>
                  runVerifyOpenAICli({
                    env: {
                      [LIVE_VERIFY_OPT_IN_ENV]: "1",
                      [LIVE_VERIFY_KEY_FILE_ENV]: untouchedKeyFile,
                      [LIVE_VERIFY_MAX_USD_ENV]: maxUsdEnv,
                    },
                    argv: [],
                    projectRoot: mockRepo,
                    tempBaseDir,
                    writeLine: () => undefined,
                    fixtureTransport: guardTransport,
                    fixedMarkerHex: SYNTHETIC_MARKER,
                    aggregateCapMicroUsd: badCap,
                    unlinkKeyFile: async () => {
                      unlinkHits += 1;
                    },
                  }),
                );
                assert.strictEqual(res.exitCode, 1);
                assert.strictEqual(
                  res.summary.outcome === "failed" ? res.summary.reasonCode : "",
                  "invalid_aggregate_cap",
                );
              }
            }
            assert.strictEqual(networkHits, 0);
            assert.strictEqual(unlinkHits, 0);
            assert.strictEqual(
              yield* Effect.promise(() => NodeFSP.readFile(untouchedKeyFile, "utf8")),
              untouchedContent,
            );
            assert.deepStrictEqual(yield* Effect.promise(() => NodeFSP.readdir(tempBaseDir)), []);
          } finally {
            yield* Effect.promise(() =>
              NodeFSP.rm(outerTemp, { recursive: true, force: true }).catch(() => undefined),
            );
          }
        }),
      ),
  );

  it.live(
    "distinguishes sanitized discovery HTTP, network, timeout, and nested guard failures with zero retries and zero secret leaks",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const outerTemp = yield* Effect.promise(() =>
            NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "ec-openai-discovery-diag-")),
          );
          const mockRepo = NodePath.join(outerTemp, "mock-repo");
          const outsideDir = NodePath.join(outerTemp, "outside");
          const tempBaseDir = NodePath.join(outerTemp, "work");
          const leakedBodyToken = "upstream_secret_body_9f8e7d";
          const leakedHeaderToken = "x-secret-hdr-7c6b5a";
          const leakedArbitraryCode = "secret_vendor_code_4a3b2c";

          try {
            yield* Effect.promise(() => NodeFSP.mkdir(mockRepo, { recursive: true }));
            yield* Effect.promise(() => NodeFSP.mkdir(outsideDir, { recursive: true }));
            yield* Effect.promise(() => NodeFSP.mkdir(tempBaseDir, { recursive: true }));

            const discoveryCases: ReadonlyArray<{
              readonly name: string;
              readonly expectedReasonCode: string;
              readonly timeoutMs?: number | undefined;
              readonly handler: typeof globalThis.fetch;
            }> = [
              {
                name: "http-401-auth",
                expectedReasonCode: "sdk_rejected",
                handler: async () =>
                  new Response(
                    JSON.stringify({
                      error: {
                        type: "authentication_error",
                        code: leakedArbitraryCode,
                        message: `Incorrect API key ${SYNTHETIC_KEY} ${leakedBodyToken}`,
                      },
                    }),
                    {
                      status: 401,
                      headers: {
                        "content-type": "application/json",
                        "x-request-id": leakedHeaderToken,
                      },
                    },
                  ),
              },
              {
                name: "http-403-permission",
                expectedReasonCode: "sdk_restricted",
                handler: async () =>
                  new Response(
                    JSON.stringify({
                      error: {
                        type: "permission_error",
                        code: "access_denied",
                        message: `Permission denied ${SYNTHETIC_KEY} ${leakedBodyToken}`,
                      },
                    }),
                    {
                      status: 403,
                      headers: {
                        "content-type": "application/json",
                        "x-request-id": leakedHeaderToken,
                      },
                    },
                  ),
              },
              {
                name: "http-404-restricted",
                expectedReasonCode: "sdk_restricted",
                handler: async () =>
                  new Response(
                    JSON.stringify({
                      error: {
                        type: "not_found_error",
                        code: leakedArbitraryCode,
                        message: `Not found ${leakedBodyToken}`,
                      },
                    }),
                    { status: 404, headers: { "content-type": "application/json" } },
                  ),
              },
              {
                name: "http-429-rate-limit",
                expectedReasonCode: "sdk_rate_limited",
                handler: async () =>
                  new Response(
                    JSON.stringify({
                      error: {
                        type: "requests",
                        code: "rate_limit_exceeded",
                        message: `Too many requests ${leakedBodyToken}`,
                      },
                    }),
                    { status: 429, headers: { "content-type": "application/json" } },
                  ),
              },
              {
                name: "http-429-credit-exhausted",
                expectedReasonCode: "sdk_credit_exhausted",
                handler: async () =>
                  new Response(
                    JSON.stringify({
                      error: {
                        type: "insufficient_quota",
                        code: "insufficient_quota",
                        message: `Quota exhausted ${leakedBodyToken}`,
                      },
                    }),
                    { status: 429, headers: { "content-type": "application/json" } },
                  ),
              },
              {
                name: "http-429-spend-limit",
                expectedReasonCode: "sdk_spend_limit_reached",
                handler: async () =>
                  new Response(
                    JSON.stringify({
                      error: {
                        type: "insufficient_quota",
                        code: "project_spend_limit_exceeded",
                        message: `Spend limit ${leakedBodyToken}`,
                      },
                    }),
                    { status: 429, headers: { "content-type": "application/json" } },
                  ),
              },
              {
                name: "http-402-credit",
                expectedReasonCode: "sdk_credit_exhausted",
                handler: async () =>
                  new Response(
                    JSON.stringify({
                      error: {
                        type: "billing_error",
                        code: leakedArbitraryCode,
                        message: `Payment required ${leakedBodyToken}`,
                      },
                    }),
                    { status: 402, headers: { "content-type": "application/json" } },
                  ),
              },
              {
                name: "http-400-malformed",
                expectedReasonCode: "sdk_bad_request",
                handler: async () =>
                  new Response(
                    JSON.stringify({
                      error: {
                        type: "invalid_request_error",
                        code: leakedArbitraryCode,
                        message: `Malformed request ${leakedBodyToken}`,
                      },
                    }),
                    { status: 400, headers: { "content-type": "application/json" } },
                  ),
              },
              {
                name: "http-422-malformed",
                expectedReasonCode: "sdk_bad_request",
                handler: async () =>
                  new Response(
                    JSON.stringify({
                      error: {
                        type: "unprocessable_entity",
                        code: leakedArbitraryCode,
                        message: `Unprocessable ${leakedBodyToken}`,
                      },
                    }),
                    { status: 422, headers: { "content-type": "application/json" } },
                  ),
              },
              {
                name: "http-503-server",
                expectedReasonCode: "sdk_upstream_error",
                handler: async () =>
                  new Response(`Service Unavailable ${SYNTHETIC_KEY} ${leakedBodyToken}`, {
                    status: 503,
                    headers: {
                      "content-type": "text/plain",
                      "x-request-id": leakedHeaderToken,
                    },
                  }),
              },
              {
                name: "network-failure",
                expectedReasonCode: "sdk_unreachable",
                handler: async () => {
                  throw new TypeError(`connect ECONNREFUSED ${SYNTHETIC_KEY} ${leakedBodyToken}`);
                },
              },
              {
                name: "timeout-failure",
                expectedReasonCode: "sdk_unreachable",
                timeoutMs: 40,
                handler: async (_reqInput, init) =>
                  await new Promise<Response>((_resolve, reject) => {
                    const onAbort = () => reject(new DOMException("Timed out", "AbortError"));
                    if (init?.signal?.aborted) {
                      onAbort();
                      return;
                    }
                    init?.signal?.addEventListener("abort", onAbort, { once: true });
                  }),
              },
              {
                name: "nested-guard-redirect",
                expectedReasonCode: "redirect_rejected",
                handler: async () =>
                  new Response(null, {
                    status: 302,
                    headers: { location: "https://example.invalid/v1/models" },
                  }),
              },
              {
                name: "nested-guard-malformed-json",
                expectedReasonCode: "malformed_models_response",
                handler: async () =>
                  new Response(`not-json ${SYNTHETIC_KEY} ${leakedBodyToken}`, {
                    status: 200,
                    headers: { "content-type": "application/json" },
                  }),
              },
              {
                name: "nested-guard-paginated",
                expectedReasonCode: "models_pagination_or_shape_rejected",
                handler: async () =>
                  new Response(
                    JSON.stringify({
                      object: "list",
                      has_more: true,
                      data: [{ id: READ_PROOF_MODEL_ID, created: 1, owned_by: "openai" }],
                    }),
                    { status: 200, headers: { "content-type": "application/json" } },
                  ),
              },
              {
                name: "empty-models-list",
                expectedReasonCode: "luna_model_not_discovered",
                handler: async () =>
                  new Response(JSON.stringify({ object: "list", has_more: false, data: [] }), {
                    status: 200,
                    headers: { "content-type": "application/json" },
                  }),
              },
            ];

            for (const testCase of discoveryCases) {
              const keyFile = NodePath.join(outsideDir, `diag-${testCase.name}.txt`);
              yield* Effect.promise(() =>
                NodeFSP.writeFile(keyFile, `${SYNTHETIC_KEY}\n`, { mode: 0o600 }),
              );
              let calls = 0;
              let sawOrgOrProjHeader = false;
              const lines: Array<string> = [];
              const res = yield* Effect.promise(() =>
                runVerifyOpenAICli({
                  env: {
                    [LIVE_VERIFY_OPT_IN_ENV]: "1",
                    [LIVE_VERIFY_KEY_FILE_ENV]: keyFile,
                  },
                  argv: [],
                  projectRoot: mockRepo,
                  tempBaseDir,
                  writeLine: (line) => lines.push(line),
                  fixtureTransport: {
                    baseURL: OPENAI_API_BASE_URL,
                    ...(testCase.timeoutMs !== undefined ? { timeoutMs: testCase.timeoutMs } : {}),
                    fetch: async (reqInput, init) => {
                      calls += 1;
                      const headers = new Headers(
                        init?.headers ??
                          (reqInput instanceof Request ? reqInput.headers : undefined),
                      );
                      if (headers.has("openai-organization") || headers.has("openai-project")) {
                        sawOrgOrProjHeader = true;
                      }
                      return await testCase.handler(reqInput, init);
                    },
                  },
                  fixedMarkerHex: SYNTHETIC_MARKER,
                }),
              );
              assert.strictEqual(res.exitCode, 1, `${testCase.name} must exit 1`);
              assert.strictEqual(res.summary.outcome, "failed", `${testCase.name} must fail`);
              if (res.summary.outcome === "failed") {
                assert.strictEqual(
                  res.summary.reasonCode,
                  testCase.expectedReasonCode,
                  `${testCase.name} expected ${testCase.expectedReasonCode}, got ${res.summary.reasonCode}`,
                );
                assert.isAbove(res.summary.message.length, 0);
              }
              assert.strictEqual(
                calls,
                1,
                `${testCase.name} must issue exactly 1 request (no retries)`,
              );
              assert.isFalse(sawOrgOrProjHeader, `${testCase.name} must omit org/project headers`);
              const serialized = lines.join("\n");
              assert.notInclude(serialized, SYNTHETIC_KEY, `${testCase.name} leaked key`);
              assert.notInclude(serialized, SYNTHETIC_MARKER, `${testCase.name} leaked marker`);
              assert.notInclude(serialized, leakedBodyToken, `${testCase.name} leaked body`);
              assert.notInclude(serialized, leakedHeaderToken, `${testCase.name} leaked header`);
              assert.notInclude(serialized, leakedArbitraryCode, `${testCase.name} leaked code`);
              assert.deepStrictEqual(yield* Effect.promise(() => NodeFSP.readdir(tempBaseDir)), []);
            }

            // Direct classifier check: OpenAISdkError arbitrary code/detail never leaks.
            const badReqClassified = classifyReadProofError(
              new OpenAISdkError({
                kind: "unknown",
                status: 400,
                code: leakedArbitraryCode,
                detail: `secret detail ${SYNTHETIC_KEY}`,
              }),
            );
            assert.strictEqual(badReqClassified.reasonCode, "sdk_bad_request");
            assert.notInclude(badReqClassified.message, SYNTHETIC_KEY);
            assert.notInclude(badReqClassified.message, leakedArbitraryCode);

            const authClassified = classifyReadProofError(
              new OpenAISdkError({
                kind: "rejected",
                status: 401,
                code: leakedArbitraryCode,
                detail: `secret detail ${SYNTHETIC_KEY}`,
              }),
            );
            assert.strictEqual(authClassified.reasonCode, "sdk_rejected");
            assert.notInclude(authClassified.message, SYNTHETIC_KEY);
            assert.notInclude(authClassified.message, leakedArbitraryCode);
          } finally {
            yield* Effect.promise(() =>
              NodeFSP.rm(outerTemp, { recursive: true, force: true }).catch(() => undefined),
            );
          }
        }),
      ),
  );

  it.live(
    "preserves allowlisted 401 rejection categories while redacting unknown codes and distinct synthetic keys",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const outerTemp = yield* Effect.promise(() =>
            NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "ec-openai-401-categories-")),
          );
          const mockRepo = NodePath.join(outerTemp, "mock-repo");
          const outsideDir = NodePath.join(outerTemp, "outside");
          const tempBaseDir = NodePath.join(outerTemp, "work");
          const distinctKeyA = "sk-distinct-auth-repro-alpha-11223344556677889900";
          const distinctKeyB = "sk-distinct-auth-repro-bravo-00998877665544332211";
          const leakedBodySentinel = "raw_401_body_sentinel_5d4c3b";
          const leakedHeaderSentinel = "raw_401_header_sentinel_2a1f0e";
          const unknownCodeSentinel = "unknown_vendor_401_code_9z8y7x";

          try {
            yield* Effect.promise(() => NodeFSP.mkdir(mockRepo, { recursive: true }));
            yield* Effect.promise(() => NodeFSP.mkdir(outsideDir, { recursive: true }));
            yield* Effect.promise(() => NodeFSP.mkdir(tempBaseDir, { recursive: true }));

            const cases: ReadonlyArray<{
              readonly name: string;
              readonly key: string;
              readonly upstreamCode: string;
              readonly expectedReasonCode: string;
            }> = [
              {
                name: "invalid-api-key",
                key: distinctKeyA,
                upstreamCode: "invalid_api_key",
                expectedReasonCode: "sdk_rejected_invalid_api_key",
              },
              {
                name: "invalid-organization",
                key: distinctKeyB,
                upstreamCode: "invalid_organization",
                expectedReasonCode: "sdk_rejected_invalid_organization",
              },
              {
                name: "invalid-project",
                key: distinctKeyA,
                upstreamCode: "invalid_project",
                expectedReasonCode: "sdk_rejected_invalid_project",
              },
              {
                name: "ip-restricted",
                key: distinctKeyB,
                upstreamCode: "ip_not_allowed",
                expectedReasonCode: "sdk_rejected_ip_restricted",
              },
              {
                name: "unknown-fallback",
                key: distinctKeyA,
                upstreamCode: unknownCodeSentinel,
                expectedReasonCode: "sdk_rejected",
              },
            ];

            for (const testCase of cases) {
              const direct = classifyReadProofError(
                new OpenAISdkError({
                  kind: "rejected",
                  status: 401,
                  code: testCase.upstreamCode,
                  detail: `raw ${testCase.key} ${leakedBodySentinel}`,
                }),
              );
              assert.strictEqual(direct.reasonCode, testCase.expectedReasonCode, testCase.name);
              assert.notInclude(direct.message, testCase.key);
              assert.notInclude(direct.message, leakedBodySentinel);
              assert.notInclude(direct.message, unknownCodeSentinel);

              const keyFile = NodePath.join(outsideDir, `repro-${testCase.name}.txt`);
              yield* Effect.promise(() =>
                NodeFSP.writeFile(keyFile, `${testCase.key}\n`, { mode: 0o600 }),
              );
              let calls = 0;
              let observedAuthHeader: string | null = null;
              const lines: Array<string> = [];
              const result = yield* Effect.promise(() =>
                runVerifyOpenAICli({
                  env: {
                    [LIVE_VERIFY_OPT_IN_ENV]: "1",
                    [LIVE_VERIFY_KEY_FILE_ENV]: keyFile,
                  },
                  argv: [],
                  projectRoot: mockRepo,
                  tempBaseDir,
                  writeLine: (line) => lines.push(line),
                  fixtureTransport: {
                    baseURL: OPENAI_API_BASE_URL,
                    fetch: async (reqInput, init) => {
                      calls += 1;
                      const headers = new Headers(
                        init?.headers ??
                          (reqInput instanceof Request ? reqInput.headers : undefined),
                      );
                      observedAuthHeader = headers.get("authorization");
                      return new Response(
                        JSON.stringify({
                          error: {
                            type: "authentication_error",
                            code: testCase.upstreamCode,
                            message: `Rejected ${testCase.key} ${leakedBodySentinel}`,
                          },
                        }),
                        {
                          status: 401,
                          headers: {
                            "content-type": "application/json",
                            "x-request-id": leakedHeaderSentinel,
                          },
                        },
                      );
                    },
                  },
                  fixedMarkerHex: SYNTHETIC_MARKER,
                }),
              );

              assert.strictEqual(result.exitCode, 1, testCase.name);
              assert.strictEqual(result.summary.outcome, "failed", testCase.name);
              if (result.summary.outcome === "failed") {
                assert.strictEqual(
                  result.summary.reasonCode,
                  testCase.expectedReasonCode,
                  testCase.name,
                );
              }
              assert.strictEqual(calls, 1, testCase.name);
              assert.strictEqual(observedAuthHeader, `Bearer ${testCase.key}`, testCase.name);
              const output = lines.join("\n");
              assert.notInclude(output, testCase.key);
              assert.notInclude(output, leakedBodySentinel);
              assert.notInclude(output, leakedHeaderSentinel);
              assert.notInclude(output, unknownCodeSentinel);
            }
          } finally {
            yield* Effect.promise(() =>
              NodeFSP.rm(outerTemp, { recursive: true, force: true }).catch(() => undefined),
            );
          }
        }),
      ),
  );

  it.live(
    "enforces exact Bearer forwarding before HTTP, isolates ambient org/project env, and supports strict EC_OPENAI_VERIFY_AUTH_ONLY=1 single models check",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const outerTemp = yield* Effect.promise(() =>
            NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "ec-openai-auth-only-")),
          );
          const mockRepo = NodePath.join(outerTemp, "mock-repo");
          const outsideDir = NodePath.join(outerTemp, "outside");
          const tempBaseDir = NodePath.join(outerTemp, "work");
          const distinctKey1 = "sk-auth-only-distinct-one-1234567890abcdef1234";
          const distinctKey2 = "sk-auth-only-distinct-two-fedcba09876543214321";
          const wrongKey = "sk-auth-only-mismatched-key-0000000000000000000";
          const leakedModelId = "gpt-secret-sentinel-model-887766";

          try {
            yield* Effect.promise(() => NodeFSP.mkdir(mockRepo, { recursive: true }));
            yield* Effect.promise(() => NodeFSP.mkdir(outsideDir, { recursive: true }));
            yield* Effect.promise(() => NodeFSP.mkdir(tempBaseDir, { recursive: true }));

            // 1) Guarded fetch rejects Bearer mismatch before any HTTP in both read-proof and auth-only modes.
            let stubHits = 0;
            const countingStub: typeof globalThis.fetch = async () => {
              stubHits += 1;
              return new Response(JSON.stringify({ object: "list", has_more: false, data: [] }), {
                status: 200,
                headers: { "content-type": "application/json" },
              });
            };
            const readProofGuard = makeGuardedReadProofFetch({
              baseFetch: countingStub,
              allowedOrigin: "https://api.openai.com",
              requireHttps: true,
              expectedStep1Params: buildReadProofStep1Params(),
              expectedApiKey: distinctKey1,
            });
            const authOnlyGuard = makeGuardedReadProofFetch({
              baseFetch: countingStub,
              allowedOrigin: "https://api.openai.com",
              requireHttps: true,
              authOnly: true,
              expectedApiKey: distinctKey1,
            });

            for (const guard of [readProofGuard, authOnlyGuard]) {
              const caught = yield* Effect.promise(async () => {
                try {
                  await guard.fetch("https://api.openai.com/v1/models", {
                    method: "GET",
                    headers: { authorization: `Bearer ${wrongKey}` },
                  });
                  return null;
                } catch (error) {
                  return error;
                }
              });
              const classified = classifyReadProofError(caught);
              assert.strictEqual(classified.reasonCode, "auth_header_mismatch");
              assert.notInclude(classified.message, distinctKey1);
              assert.notInclude(classified.message, wrongKey);
            }
            assert.strictEqual(stubHits, 0, "Bearer mismatch must reject before any HTTP");

            // Auth-only guard rejects POST and rejects any second request before HTTP.
            const postErr = yield* Effect.promise(async () => {
              try {
                await authOnlyGuard.fetch("https://api.openai.com/v1/responses", {
                  method: "POST",
                  headers: { authorization: `Bearer ${distinctKey1}` },
                  body: JSON.stringify({ model: READ_PROOF_MODEL_ID }),
                });
                return null;
              } catch (error) {
                return error;
              }
            });
            assert.strictEqual(
              classifyReadProofError(postErr).reasonCode,
              "unexpected_request_order",
            );
            assert.strictEqual(stubHits, 0);

            const firstRes = yield* Effect.promise(() =>
              authOnlyGuard.fetch("https://api.openai.com/v1/models", {
                method: "GET",
                headers: { authorization: `Bearer ${distinctKey1}` },
              }),
            );
            assert.strictEqual(firstRes.status, 200);
            assert.strictEqual(stubHits, 1);

            const secondErr = yield* Effect.promise(async () => {
              try {
                await authOnlyGuard.fetch("https://api.openai.com/v1/models", {
                  method: "GET",
                  headers: { authorization: `Bearer ${distinctKey1}` },
                });
                return null;
              } catch (error) {
                return error;
              }
            });
            assert.strictEqual(classifyReadProofError(secondErr).reasonCode, "excess_requests");
            assert.strictEqual(stubHits, 1, "Auth-only guard must not dispatch a second request");

            // 2) Live auth-only helper refuses live HTTPS without explicit opt-in.
            const unauthLiveExit = yield* Effect.exit(
              runIsolatedOpenAIAuthCheck({
                apiKey: distinctKey1,
              }),
            );
            assert.isTrue(Exit.isFailure(unauthLiveExit));
            if (Exit.isFailure(unauthLiveExit)) {
              const err = Cause.findErrorOption(unauthLiveExit.cause);
              assert.strictEqual(err._tag, "Some");
              if (err._tag === "Some") {
                assert.strictEqual(
                  classifyReadProofError(err.value).reasonCode,
                  "live_mode_not_authorized",
                );
              }
            }

            // 3) Invalid EC_OPENAI_VERIFY_AUTH_ONLY values reject before touching or unlinking key file.
            for (const badValue of ["", "0", "true", "false", "2", " 1 "]) {
              const untouchedKeyFile = NodePath.join(
                outsideDir,
                `bad-auth-only-${badValue.trim() || "empty"}.txt`,
              );
              yield* Effect.promise(() =>
                NodeFSP.writeFile(untouchedKeyFile, distinctKey1, { mode: 0o600 }),
              );
              let fetchCalled = false;
              const res = yield* Effect.promise(() =>
                runVerifyOpenAICli({
                  env: {
                    [LIVE_VERIFY_OPT_IN_ENV]: "1",
                    [LIVE_VERIFY_KEY_FILE_ENV]: untouchedKeyFile,
                    [LIVE_VERIFY_AUTH_ONLY_ENV]: badValue,
                  },
                  argv: [],
                  projectRoot: mockRepo,
                  tempBaseDir,
                  writeLine: () => undefined,
                  fixtureTransport: {
                    baseURL: OPENAI_API_BASE_URL,
                    fetch: async () => {
                      fetchCalled = true;
                      return new Response(null, { status: 500 });
                    },
                  },
                }),
              );
              assert.strictEqual(res.exitCode, 1, `badValue=${JSON.stringify(badValue)}`);
              assert.strictEqual(res.summary.outcome, "failed");
              if (res.summary.outcome === "failed") {
                assert.strictEqual(res.summary.reasonCode, "invalid_auth_only_env");
              }
              assert.isFalse(fetchCalled, "Invalid auth-only mode must make zero HTTP calls");
              const stillExists = yield* Effect.promise(() =>
                NodeFSP.access(untouchedKeyFile).then(
                  () => true,
                  () => false,
                ),
              );
              assert.isTrue(stillExists, "Key file must remain untouched on invalid mode");
            }

            // 4) Auth-only without EC_OPENAI_LIVE_VERIFY=1 rejects before consuming key file when live.
            const liveNoOptInKeyFile = NodePath.join(outsideDir, "live-no-optin-auth-only.txt");
            yield* Effect.promise(() =>
              NodeFSP.writeFile(liveNoOptInKeyFile, distinctKey1, { mode: 0o600 }),
            );
            const liveNoOptInRes = yield* Effect.promise(() =>
              runVerifyOpenAICli({
                env: {
                  [LIVE_VERIFY_KEY_FILE_ENV]: liveNoOptInKeyFile,
                  [LIVE_VERIFY_AUTH_ONLY_ENV]: "1",
                },
                argv: [],
                projectRoot: mockRepo,
                tempBaseDir,
                writeLine: () => undefined,
              }),
            );
            assert.strictEqual(liveNoOptInRes.exitCode, 1);
            assert.strictEqual(liveNoOptInRes.summary.outcome, "failed");
            if (liveNoOptInRes.summary.outcome === "failed") {
              assert.strictEqual(liveNoOptInRes.summary.reasonCode, "live_opt_in_required");
            }
            assert.isTrue(
              yield* Effect.promise(() =>
                NodeFSP.access(liveNoOptInKeyFile).then(
                  () => true,
                  () => false,
                ),
              ),
            );

            // 5) EC_OPENAI_VERIFY_AUTH_ONLY=1 forwards exact consumed key, ignores ambient org/project env,
            // unlinks key file before network, runs one GET /v1/models with zero temp/workflow startup, and reports minimal summary.
            const authKeyFile1 = NodePath.join(outsideDir, "auth-only-pass-1.txt");
            yield* Effect.promise(() =>
              NodeFSP.writeFile(authKeyFile1, `${distinctKey1}\n`, { mode: 0o600 }),
            );

            const observed: Array<{
              readonly url: string;
              readonly method: string;
              readonly redirect: string | undefined;
              readonly auth: string | null;
              readonly org: string | null;
              readonly proj: string | null;
              readonly keyFileExistedAtRequest: boolean;
              readonly tempEntriesAtRequest: ReadonlyArray<string>;
            }> = [];

            const passLines: Array<string> = [];
            const passRes = yield* Effect.promise(() =>
              withAmbientOpenAIScopeEnv(
                {
                  orgId: "org_ambient_must_not_inherit",
                  projectId: "proj_ambient_must_not_inherit",
                },
                () =>
                  runVerifyOpenAICli({
                    env: {
                      [LIVE_VERIFY_OPT_IN_ENV]: "1",
                      [LIVE_VERIFY_KEY_FILE_ENV]: authKeyFile1,
                      [LIVE_VERIFY_AUTH_ONLY_ENV]: "1",
                    },
                    argv: [],
                    projectRoot: mockRepo,
                    tempBaseDir,
                    writeLine: (line) => passLines.push(line),
                    fixtureTransport: {
                      baseURL: OPENAI_API_BASE_URL,
                      fetch: async (reqInput, init) => {
                        const url =
                          typeof reqInput === "string"
                            ? reqInput
                            : reqInput instanceof URL
                              ? reqInput.toString()
                              : reqInput.url;
                        const headers = new Headers(
                          init?.headers ??
                            (reqInput instanceof Request ? reqInput.headers : undefined),
                        );
                        const keyFileExistedAtRequest = await NodeFSP.access(authKeyFile1).then(
                          () => true,
                          () => false,
                        );
                        const tempEntriesAtRequest = await NodeFSP.readdir(tempBaseDir);
                        observed.push({
                          url,
                          method: (init?.method ?? "GET").toUpperCase(),
                          redirect: init?.redirect,
                          auth: headers.get("authorization"),
                          org: headers.get("openai-organization"),
                          proj: headers.get("openai-project"),
                          keyFileExistedAtRequest,
                          tempEntriesAtRequest,
                        });
                        return new Response(
                          JSON.stringify({
                            object: "list",
                            has_more: false,
                            data: [
                              { id: leakedModelId, created: 1_750_000_000, owned_by: "openai" },
                              { id: "gpt-4o-mini", created: 1_750_000_001, owned_by: "openai" },
                            ],
                          }),
                          { status: 200, headers: { "content-type": "application/json" } },
                        );
                      },
                    },
                  }),
              ),
            );

            assert.strictEqual(passRes.exitCode, 0, JSON.stringify(passRes.summary));
            assert.deepStrictEqual(passRes.summary, {
              outcome: "passed",
              mode: "auth_only",
              discoveredModelCount: 2,
              generationCount: 0,
            });
            assert.strictEqual(observed.length, 1);
            assert.strictEqual(observed[0]?.url, "https://api.openai.com/v1/models");
            assert.strictEqual(observed[0]?.method, "GET");
            assert.strictEqual(observed[0]?.redirect, "error");
            assert.strictEqual(observed[0]?.auth, `Bearer ${distinctKey1}`);
            assert.isNull(observed[0]?.org, "Must not inherit ambient OPENAI_ORG_ID");
            assert.isNull(observed[0]?.proj, "Must not inherit ambient OPENAI_PROJECT_ID");
            assert.isFalse(observed[0]?.keyFileExistedAtRequest);
            assert.deepStrictEqual(
              observed[0]?.tempEntriesAtRequest,
              [],
              "Auth-only mode must not create disposable workflow state",
            );
            const passSerialized = passLines.join("\n");
            assert.notInclude(passSerialized, distinctKey1);
            assert.notInclude(passSerialized, leakedModelId);
            assert.notInclude(passSerialized, "org_ambient_must_not_inherit");
            assert.notInclude(passSerialized, "proj_ambient_must_not_inherit");

            // 6) Distinct second credential with explicit org/project + 401 IP restriction + redirect/pagination refusal in auth-only mode.
            const authOnlyErrorCases: ReadonlyArray<{
              readonly name: string;
              readonly expectedReasonCode: string;
              readonly handler: typeof globalThis.fetch;
            }> = [
              {
                name: "401-ip-restricted",
                expectedReasonCode: "sdk_rejected_ip_restricted",
                handler: async () =>
                  new Response(
                    JSON.stringify({
                      error: {
                        type: "authentication_error",
                        code: "ip_not_allowed",
                        message: `IP denied for ${distinctKey2}`,
                      },
                    }),
                    { status: 401, headers: { "content-type": "application/json" } },
                  ),
              },
              {
                name: "redirect-blocked",
                expectedReasonCode: "redirect_rejected",
                handler: async () =>
                  new Response(null, {
                    status: 302,
                    headers: { location: "https://example.invalid/v1/models" },
                  }),
              },
              {
                name: "pagination-blocked",
                expectedReasonCode: "models_pagination_or_shape_rejected",
                handler: async () =>
                  new Response(
                    JSON.stringify({
                      object: "list",
                      has_more: true,
                      data: [{ id: READ_PROOF_MODEL_ID, created: 1, owned_by: "openai" }],
                    }),
                    { status: 200, headers: { "content-type": "application/json" } },
                  ),
              },
            ];

            for (const testCase of authOnlyErrorCases) {
              const keyFile2 = NodePath.join(outsideDir, `auth-only-${testCase.name}.txt`);
              yield* Effect.promise(() =>
                NodeFSP.writeFile(keyFile2, distinctKey2, { mode: 0o600 }),
              );
              let calls = 0;
              let seenAuth: string | null = null;
              let seenOrg: string | null = null;
              let seenProj: string | null = null;
              const lines: Array<string> = [];
              const errRes = yield* Effect.promise(() =>
                runVerifyOpenAICli({
                  env: {
                    [LIVE_VERIFY_OPT_IN_ENV]: "1",
                    [LIVE_VERIFY_KEY_FILE_ENV]: keyFile2,
                    [LIVE_VERIFY_AUTH_ONLY_ENV]: "1",
                    [LIVE_VERIFY_ORG_ID_ENV]: "org_explicit_check",
                    [LIVE_VERIFY_PROJECT_ID_ENV]: "proj_explicit_check",
                  },
                  argv: [],
                  projectRoot: mockRepo,
                  tempBaseDir,
                  writeLine: (line) => lines.push(line),
                  fixtureTransport: {
                    baseURL: OPENAI_API_BASE_URL,
                    fetch: async (reqInput, init) => {
                      calls += 1;
                      const headers = new Headers(
                        init?.headers ??
                          (reqInput instanceof Request ? reqInput.headers : undefined),
                      );
                      seenAuth = headers.get("authorization");
                      seenOrg = headers.get("openai-organization");
                      seenProj = headers.get("openai-project");
                      return await testCase.handler(reqInput, init);
                    },
                  },
                }),
              );
              assert.strictEqual(errRes.exitCode, 1, testCase.name);
              assert.strictEqual(errRes.summary.outcome, "failed", testCase.name);
              if (errRes.summary.outcome === "failed") {
                assert.strictEqual(
                  errRes.summary.reasonCode,
                  testCase.expectedReasonCode,
                  testCase.name,
                );
              }
              assert.strictEqual(calls, 1, `${testCase.name} must not retry`);
              assert.strictEqual(seenAuth, `Bearer ${distinctKey2}`, testCase.name);
              assert.strictEqual(seenOrg, "org_explicit_check", testCase.name);
              assert.strictEqual(seenProj, "proj_explicit_check", testCase.name);
              const out = lines.join("\n");
              assert.notInclude(out, distinctKey2);
              assert.notInclude(out, "org_explicit_check");
              assert.notInclude(out, "proj_explicit_check");
            }
          } finally {
            yield* Effect.promise(() =>
              NodeFSP.rm(outerTemp, { recursive: true, force: true }).catch(() => undefined),
            );
          }
        }),
      ),
  );
});

export { OPENAI_API_BASE_URL, OpenAIGateError, OpenAIReadProofGuardError };
