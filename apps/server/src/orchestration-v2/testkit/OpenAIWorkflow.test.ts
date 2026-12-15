// @effect-diagnostics nodeBuiltinImport:off -- Uses Node fs/os/path to stage isolated disposable one-use secret files outside the repository.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@egresscode/contracts";
import {
  createOpenAIClient,
  getOpenAIModelProfile,
  OpenAIGateError,
  OpenAISdkTestTransport,
  snapshotOpenAIModelRates,
  type OpenAIAccountingService,
  type OpenAIReservation,
  type OpenAISpendSnapshot,
} from "@egresscode/provider-openai/server";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import {
  LIVE_VERIFY_KEY_FILE_ENV,
  LIVE_VERIFY_OPT_IN_ENV,
  runVerifyOpenAICli,
} from "../../../scripts/verify-openai.ts";
import {
  makeOpenAIResponsesFixture,
  type ScriptedOpenAIHttpResponse,
} from "./OpenAIResponsesFixture.ts";
import {
  buildReadProofStep1Params,
  makeBoundedReadProofAccounting,
  makeGuardedReadProofFetch,
  OpenAIReadProofGuardError,
  READ_PROOF_AGGREGATE_CAP_MICRO_USD,
  READ_PROOF_CONSERVATIVE_DEBIT_PER_ATTEMPT_MICRO_USD,
  READ_PROOF_MODEL_ID,
  runIsolatedOpenAIReadProof,
  runOpenAIReadProof,
  verifyPinnedLunaCatalogProfile,
} from "./OpenAIWorkflow.ts";

const SYNTHETIC_MARKER = "0123456789abcdef0123456789abcdef";
const SYNTHETIC_KEY = "sk-offline-verify-synthetic-key-9876543210abcdef";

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
            if (summary.outcome === "passed") {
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
});

export { OpenAIGateError, OpenAIReadProofGuardError };
