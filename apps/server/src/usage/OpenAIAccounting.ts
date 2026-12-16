import {
  ProviderInstanceId,
  UsageReadError,
  type OpenAIApiBudgetSettings,
  type OpenAIPromotionalGrant,
} from "@egresscode/contracts";
import type { ProviderUsageScan, UsageRecord } from "@egresscode/provider-core/server/usage";
import {
  areOpenAISpendSnapshotsEquivalent,
  calculateOpenAIReservationUpperBound,
  calculateOpenAIUsageCost,
  checkOpenAIGrant,
  formatOpenAIBudgetPolicyFingerprint,
  getOpenAIModelProfile,
  microUsdToUsd,
  normalizeOpenAIUsageTokens,
  OpenAIAccounting,
  OpenAIGateError,
  OpenAIRateSnapshot,
  resolveUnattributedCacheWriteTtl,
  resolveUtcMonthlyBillingPeriod,
  snapshotOpenAIModelRates,
  type OpenAIAccountingService,
  type OpenAIAttributionFilter,
  type OpenAIAttributionSummary,
  type OpenAIBudgetScope,
  type OpenAICacheWriteTtl,
  type OpenAIRequestId,
  type OpenAIRequestQuote,
  type OpenAIReservation,
  type OpenAIReservationCacheWriteTtl,
  type OpenAISettlement,
  type OpenAISpendSnapshot,
} from "@egresscode/provider-openai/server";
import * as NodeSqliteClient from "@egresscode/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ServerSettings from "../serverSettings.ts";
import { grantSnapshot, nextGrantCheck, makeGrantFeed } from "./OpenAIGrant.ts";
import * as Shared from "./OpenAISharedBudget.ts";

const decodeRateSnapshot = Schema.decodeUnknownSync(Schema.fromJsonString(OpenAIRateSnapshot));
const encodeRateSnapshotEffect = Schema.encodeEffect(Schema.fromJsonString(OpenAIRateSnapshot));
const isOpenAIGateError = Schema.is(OpenAIGateError);

interface AggregateRow {
  readonly settled_micro_usd: number;
  readonly active_reserved_micro_usd: number;
  readonly unresolved_hold_micro_usd: number;
  readonly active_slots: number;
  readonly unresolved_count: number;
}

interface ExistingRequestRow {
  readonly request_id: string;
  readonly status: "reserved" | "settled" | "released" | "unresolved_hold";
  readonly worst_case_cache_write_ttl: OpenAICacheWriteTtl;
  readonly rate_snapshot_json: string;
  readonly reserved_upper_bound_micro_usd: number;
  readonly response_id: string | null;
}

interface SettledScanRow {
  readonly response_id: string;
  readonly model_id: string;
  readonly provider_instance_id: string;
  readonly thread_id: string | null;
  readonly reserved_at_ms: number;
  readonly settled_at_ms: number | null;
  readonly uncached_input_tokens: number;
  readonly cached_input_tokens: number;
  readonly cache_write_tokens: number;
  readonly output_tokens: number;
  readonly reasoning_tokens: number;
  readonly input_cost_micro_usd: number;
  readonly cache_read_cost_micro_usd: number;
  readonly cache_write_cost_micro_usd: number;
  readonly output_cost_micro_usd: number;
  readonly cache_savings_micro_usd: number;
}

interface AttributionRow {
  readonly ec_project_id: string | null;
  readonly thread_id: string | null;
  readonly agent_id: string | null;
  readonly parent_thread_id: string | null;
  readonly provider_instance_id: string;
  readonly model_id: string;
  readonly input_tokens: number;
  readonly uncached_input_tokens: number;
  readonly cached_input_tokens: number;
  readonly cache_write_tokens: number;
  readonly output_tokens: number;
  readonly reasoning_tokens: number;
  readonly settled_cost_micro_usd: number;
  readonly active_reserved_micro_usd: number;
  readonly unresolved_hold_micro_usd: number;
  readonly settled_request_count: number;
  readonly unresolved_request_count: number;
  readonly active_request_count: number;
}

function normalizeOptionalId(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function buildSpendSnapshot(input: {
  readonly nowMs: number;
  readonly policy: OpenAIApiBudgetSettings;
  readonly aggregate: AggregateRow;
}): OpenAISpendSnapshot {
  const period = resolveUtcMonthlyBillingPeriod(input.nowMs, input.policy.billingPeriodAnchorDay);
  const settledSpendMicroUsd = Number(input.aggregate.settled_micro_usd ?? 0);
  const activeReservedMicroUsd = Number(input.aggregate.active_reserved_micro_usd ?? 0);
  const unresolvedHoldMicroUsd = Number(input.aggregate.unresolved_hold_micro_usd ?? 0);
  const totalCommittedMicroUsd =
    settledSpendMicroUsd + activeReservedMicroUsd + unresolvedHoldMicroUsd;
  const remainingMicroUsd = Math.max(
    0,
    input.policy.monthlySpendLimitMicroUsd - totalCommittedMicroUsd,
  );

  return {
    scope: "application",
    checkedAt: DateTime.formatIso(DateTime.makeUnsafe(input.nowMs)),
    periodStartAt: period.startAt,
    periodEndAt: period.endAt,
    periodStartMs: period.startMs,
    periodEndMs: period.endMs,
    anchorDay: period.anchorDay,
    policyFingerprint: formatOpenAIBudgetPolicyFingerprint(input.policy),
    monthlySpendLimitMicroUsd: input.policy.monthlySpendLimitMicroUsd,
    settledSpendMicroUsd,
    activeReservedMicroUsd,
    unresolvedHoldMicroUsd,
    totalCommittedMicroUsd,
    remainingMicroUsd,
    activeConcurrentRequests: Number(input.aggregate.active_slots ?? 0),
    maxConcurrentRequests: input.policy.maxConcurrentRequests,
    maxOutputTokens: input.policy.maxOutputTokens,
    unresolvedRequestCount: Number(input.aggregate.unresolved_count ?? 0),
    blockedByZeroCap: input.policy.monthlySpendLimitMicroUsd === 0,
    isLocalEstimateOnly: true,
  };
}

function mapAccountingError(detail: string, cause: unknown): OpenAIGateError {
  if (isOpenAIGateError(cause)) return cause;
  return new OpenAIGateError({
    code: "accounting_unavailable",
    detail,
    cause,
  });
}

let bootSequence = 0;

export interface MakeOpenAIAccountingOptions {
  /** Override boot identity in tests to simulate a server restart against the same database. */
  readonly bootId?: string | undefined;
  readonly grantFeed?: Effect.Effect<OpenAIPromotionalGrant | null> | undefined;
  readonly network?: Shared.Network | undefined;
}

// Single owning EC server process with one memoized OpenAIAccounting layer per SQLite DB:
// cross-boot orphan recovery converts foreign owner_boot_id rows to unresolved_hold.
// Concurrent server processes sharing the same SQLite database are not supported.
export const make = Effect.fn("OpenAIAccounting.make")(function* (
  options?: MakeOpenAIAccountingOptions,
) {
  const sql = yield* SqlClient.SqlClient;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const grantFeed = options?.grantFeed;
  const network = options?.network ?? { role: "local" };
  const random = Option.getOrUndefined(yield* Effect.serviceOption(SecureRandom.SecureRandom));
  const bootNowMs = yield* Clock.currentTimeMillis;
  const bootId =
    options?.bootId?.trim() ||
    (random ? yield* random.uuidV4() : `boot:${bootNowMs}:${++bootSequence}`);
  const pendingSettlements = new Map<OpenAIRequestId, OpenAISettlement>();
  interface BudgetSubscriber {
    readonly queue: Queue.Queue<OpenAISpendSnapshot>;
    lastDelivered: OpenAISpendSnapshot | undefined;
  }
  interface PublishedBudgetState {
    readonly snapshot: OpenAISpendSnapshot;
    readonly seq: number;
    readonly periodEndMs: number;
  }

  const serviceScope = Option.getOrUndefined(yield* Effect.serviceOption(Scope.Scope));
  const subscribers = new Set<BudgetSubscriber>();
  const lifecycleSemaphore = yield* Semaphore.make(1);
  const triggerQueue = yield* Queue.sliding<void>(1);
  const MAX_ROLLOVER_SLEEP_MS = 2_000_000_000;
  const PUBLISH_RETRY_INITIAL_BACKOFF_MS = 1_000;
  const PUBLISH_RETRY_MAX_BACKOFF_MS = 30_000;
  let commitSeq = 0;
  let publisherScope: Scope.Closeable | null = null;
  let lastPublished: PublishedBudgetState | undefined;
  let lastPolicyFingerprint: string | undefined;
  let consecutiveReadFailures = 0;
  let serviceClosed = false;

  const signalCommittedChange = Effect.sync(() => {
    commitSeq += 1;
    if (!serviceClosed && subscribers.size > 0) {
      Queue.offerUnsafe(triggerQueue, undefined);
    }
  });

  // The read-only precheck must release the same slots as the next write transaction.
  const orphanedReservation = (nowMs: number) =>
    sql`(owner_boot_id != ${bootId} OR (
      ${network.role} = 'coordinator' AND request_id GLOB 'shared:*'
      AND reserved_at_ms <= ${nowMs - 900_000}
    ))`;

  const recoverOrphanedReservationsInTx = Effect.fn("OpenAIAccounting.recoverOrphans")(function* (
    nowMs: number,
    periodEndMs: number,
  ) {
    yield* sql`
      UPDATE openai_api_accounting_requests
      SET
        status = 'unresolved_hold',
        slot_active = 0,
        hold_micro_usd = reserved_upper_bound_micro_usd,
        hold_until_ms = CASE
          WHEN hold_until_ms < ${periodEndMs} THEN ${periodEndMs}
          ELSE hold_until_ms
        END,
        settlement_reason = CASE WHEN owner_boot_id = ${bootId} THEN 'shared_timeout' ELSE 'server_restart' END,
        settlement_detail = CASE WHEN owner_boot_id = ${bootId}
          THEN 'Shared reservation still awaiting settlement after 15 minutes.'
          ELSE 'In-flight request converted to conservative hold after server restart.'
        END,
        settled_at_ms = COALESCE(settled_at_ms, ${nowMs}),
        updated_at_ms = ${nowMs}
      WHERE scope = 'application'
        AND status = 'reserved'
        AND ${orphanedReservation(nowMs)}
    `;
  });

  // Normal unresolved holds keep hold_until_ms = period.endMs from reservation time and stop counting
  // once that billing period rolls over. Orphan recovery extends hold_until_ms to cover the active period.
  const queryAggregateInPeriod = (
    nowMs: number,
    periodStartMs: number,
    periodEndMs: number,
    readOnly: boolean,
  ) => {
    const query = sql<AggregateRow>`
      SELECT
        COALESCE(SUM(CASE
          WHEN status = 'settled'
            AND reserved_at_ms < ${periodEndMs}
            AND (reserved_at_ms >= ${periodStartMs} OR period_end_ms > ${periodStartMs})
          THEN actual_cost_micro_usd
          ELSE 0
        END), 0) AS settled_micro_usd,
        COALESCE(SUM(CASE
          WHEN status = 'reserved' AND NOT orphaned
          THEN reserved_upper_bound_micro_usd
          ELSE 0
        END), 0) AS active_reserved_micro_usd,
        COALESCE(SUM(CASE
          WHEN (
            status = 'unresolved_hold'
            AND reserved_at_ms < ${periodEndMs}
            AND (reserved_at_ms >= ${periodStartMs} OR hold_until_ms > ${periodStartMs})
          ) THEN hold_micro_usd
          WHEN status = 'reserved' AND orphaned
          THEN reserved_upper_bound_micro_usd
          ELSE 0
        END), 0) AS unresolved_hold_micro_usd,
        COALESCE(SUM(CASE
          WHEN slot_active = 1 AND NOT orphaned
          THEN 1
          ELSE 0
        END), 0) AS active_slots,
        COALESCE(SUM(CASE
          WHEN (
            status = 'unresolved_hold'
            AND reserved_at_ms < ${periodEndMs}
            AND (reserved_at_ms >= ${periodStartMs} OR hold_until_ms > ${periodStartMs})
          ) OR (status = 'reserved' AND orphaned)
          THEN 1
          ELSE 0
        END), 0) AS unresolved_count
      FROM (
        SELECT *, ${orphanedReservation(nowMs)} AS orphaned
        FROM openai_api_accounting_requests
        WHERE scope = 'application'
      )
    `;
    return readOnly ? query.pipe(NodeSqliteClient.readOnly) : query;
  };

  // Convert any prior process's in-flight reservations to conservative holds immediately on startup
  // so concurrency slots are never wedged after a crash or restart.
  yield* Effect.gen(function* () {
    const nowMs = yield* Clock.currentTimeMillis;
    const settings = yield* serverSettings.getSettings;
    const period = resolveUtcMonthlyBillingPeriod(
      nowMs,
      settings.openaiApiBudget.billingPeriodAnchorDay,
    );
    yield* sql.withTransaction(recoverOrphanedReservationsInTx(nowMs, period.endMs));
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("OpenAI accounting startup recovery skipped", { cause }),
    ),
  );

  const applySettlementInTx = Effect.fn("OpenAIAccounting.applySettlementInTx")(function* (
    requestId: OpenAIRequestId,
    outcome: OpenAISettlement,
    nowMs: number,
  ) {
    const settledAtMs = outcome.settledAtMs ?? nowMs;
    const [existing] = yield* sql<ExistingRequestRow>`
      SELECT
        request_id,
        status,
        worst_case_cache_write_ttl,
        rate_snapshot_json,
        reserved_upper_bound_micro_usd,
        response_id
      FROM openai_api_accounting_requests
      WHERE request_id = ${requestId}
    `;
    if (!existing) {
      return yield* new OpenAIGateError({
        code: "reservation_not_found",
        detail: `OpenAI accounting reservation '${requestId}' was not found.`,
      });
    }

    // Settled and released-unsent states are terminal; repeated settles are idempotent no-ops.
    if (existing.status === "settled" || existing.status === "released") {
      return false;
    }

    // Never discard an unresolved hold via released_unsent; repeated holds are idempotent.
    if (existing.status === "unresolved_hold" && outcome.kind !== "settled") {
      return false;
    }

    if (outcome.kind === "released_unsent") {
      yield* sql`
        UPDATE openai_api_accounting_requests
        SET
          status = 'released',
          slot_active = 0,
          hold_micro_usd = 0,
          actual_cost_micro_usd = 0,
          settlement_reason = ${outcome.reason},
          settlement_detail = NULL,
          settled_at_ms = ${settledAtMs},
          updated_at_ms = ${nowMs}
        WHERE request_id = ${requestId}
      `;
      return true;
    }

    const rateSnapshot = decodeRateSnapshot(existing.rate_snapshot_json);
    const unattributedCacheWriteTtl = resolveUnattributedCacheWriteTtl(
      existing.worst_case_cache_write_ttl,
    );

    if (outcome.kind === "unresolved_hold") {
      const observedNormalized = outcome.observedUsage
        ? normalizeOpenAIUsageTokens(outcome.observedUsage, { unattributedCacheWriteTtl })
        : null;
      const observedCost = observedNormalized
        ? calculateOpenAIUsageCost(rateSnapshot, observedNormalized).totalMicroUsd
        : 0;
      const holdMicroUsd = Math.max(existing.reserved_upper_bound_micro_usd, observedCost);
      const responseId = normalizeOptionalId(outcome.responseId) ?? existing.response_id;

      yield* sql`
        UPDATE openai_api_accounting_requests
        SET
          status = 'unresolved_hold',
          slot_active = 0,
          hold_micro_usd = ${holdMicroUsd},
          response_id = ${responseId},
          settlement_reason = ${outcome.reason},
          settlement_detail = ${outcome.detail ?? null},
          settled_at_ms = ${settledAtMs},
          updated_at_ms = ${nowMs}
        WHERE request_id = ${requestId}
      `;
      return true;
    }

    const responseId = outcome.responseId.trim();
    const normalizedTokens = normalizeOpenAIUsageTokens(outcome.usage, {
      unattributedCacheWriteTtl,
    });
    if (responseId.length === 0 || normalizedTokens === null) {
      // Fall back to a conservative hold instead of losing spend if settlement input is malformed.
      yield* sql`
        UPDATE openai_api_accounting_requests
        SET
          status = 'unresolved_hold',
          slot_active = 0,
          hold_micro_usd = reserved_upper_bound_micro_usd,
          response_id = ${normalizeOptionalId(responseId) ?? existing.response_id},
          settlement_reason = 'missing_usage',
          settlement_detail = 'Settlement payload lacked a valid response ID or token usage counts.',
          settled_at_ms = ${settledAtMs},
          updated_at_ms = ${nowMs}
        WHERE request_id = ${requestId}
      `;
      return true;
    }

    const [duplicateResponse] = yield* sql<{ readonly request_id: string }>`
      SELECT request_id
      FROM openai_api_accounting_requests
      WHERE status = 'settled'
        AND response_id = ${responseId}
        AND request_id != ${requestId}
    `;
    if (duplicateResponse) {
      return yield* new OpenAIGateError({
        code: "duplicate_reservation_conflict",
        detail: `OpenAI response '${responseId}' is already settled under '${duplicateResponse.request_id}'.`,
      });
    }

    const cost = calculateOpenAIUsageCost(rateSnapshot, normalizedTokens);

    yield* sql`
      UPDATE openai_api_accounting_requests
      SET
        status = 'settled',
        slot_active = 0,
        hold_micro_usd = 0,
        actual_cost_micro_usd = ${cost.totalMicroUsd},
        input_cost_micro_usd = ${cost.categoryMicroUsd.input},
        cache_read_cost_micro_usd = ${cost.categoryMicroUsd.cacheRead},
        cache_write_cost_micro_usd = ${cost.categoryMicroUsd.cacheWrite},
        output_cost_micro_usd = ${cost.categoryMicroUsd.output},
        cache_savings_micro_usd = ${cost.cacheSavingsMicroUsd},
        response_id = ${responseId},
        input_tokens = ${normalizedTokens.inputTokens},
        uncached_input_tokens = ${normalizedTokens.uncachedInputTokens},
        cached_input_tokens = ${normalizedTokens.cachedInputTokens},
        cache_write_tokens = ${normalizedTokens.cacheWriteTokens},
        cache_write_30m_tokens = ${normalizedTokens.cacheWrite30mTokens},
        cache_write_12h_tokens = ${normalizedTokens.cacheWrite12hTokens},
        output_tokens = ${normalizedTokens.outputTokens},
        reasoning_tokens = ${normalizedTokens.reasoningTokens},
        settlement_reason = 'settled',
        settlement_detail = NULL,
        settled_at_ms = ${settledAtMs},
        updated_at_ms = ${nowMs}
      WHERE request_id = ${requestId}
    `;
    return true;
  });

  const flushPendingSettlements = Effect.fn("OpenAIAccounting.flushPendingSettlements")(function* (
    skipRequestId?: OpenAIRequestId,
  ) {
    if (pendingSettlements.size === 0) return;
    const entries = Array.from(pendingSettlements.entries()).filter(
      ([pendingId]) => pendingId !== skipRequestId,
    );
    if (entries.length === 0) return;

    const flushed: Array<OpenAIRequestId> = [];
    let anyChanged = false;
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const nowMs = yield* Clock.currentTimeMillis;
        for (const [pendingId, pendingOutcome] of entries) {
          const changed = yield* applySettlementInTx(pendingId, pendingOutcome, nowMs).pipe(
            Effect.catchIf(
              (err) => isOpenAIGateError(err) && err.code === "reservation_not_found",
              () => Effect.succeed(false),
            ),
          );
          if (changed) {
            anyChanged = true;
          }
          flushed.push(pendingId);
        }
      }),
    );
    // Clear entries only after the flush transaction commits.
    for (const pendingId of flushed) {
      pendingSettlements.delete(pendingId);
    }
    if (anyChanged) {
      yield* signalCommittedChange;
    }
  });

  const reserve: OpenAIAccountingService["reserve"] = Effect.fn("OpenAIAccounting.reserve")(
    function* (request: OpenAIRequestQuote) {
      const requestId = request.requestId.trim();
      if (requestId.length === 0) {
        return yield* new OpenAIGateError({
          code: "invalid_request",
          detail: "OpenAI accounting reservation requires a non-empty requestId.",
        });
      }
      const modelId = request.modelId.trim();
      const profile = getOpenAIModelProfile(modelId);
      if (!profile) {
        return yield* new OpenAIGateError({
          code: "unknown_model_pricing",
          detail: `OpenAI model '${modelId || "<missing>"}' is not in the verified Standard pricing catalog.`,
        });
      }
      if (!Number.isInteger(request.countedInputTokens) || request.countedInputTokens < 0) {
        return yield* new OpenAIGateError({
          code: "invalid_request",
          detail: "countedInputTokens must be a non-negative integer.",
        });
      }
      if (request.countedInputTokens > profile.contextWindowTokens) {
        return yield* new OpenAIGateError({
          code: "context_window_exceeded",
          detail: `Counted input tokens (${request.countedInputTokens}) exceed ${profile.id}'s context window (${profile.contextWindowTokens}).`,
        });
      }
      if (
        request.requestedMaxOutputTokens !== undefined &&
        (!Number.isInteger(request.requestedMaxOutputTokens) ||
          request.requestedMaxOutputTokens < 1)
      ) {
        return yield* new OpenAIGateError({
          code: "invalid_request",
          detail: "requestedMaxOutputTokens must be a positive integer.",
        });
      }
      const rawTtl: unknown = request.worstCaseCacheWriteTtl;
      if (rawTtl !== undefined && rawTtl !== "30m" && rawTtl !== "12h") {
        return yield* new OpenAIGateError({
          code: "invalid_request",
          detail: `Invalid worstCaseCacheWriteTtl '${String(rawTtl)}'; expected '30m' or '12h'.`,
        });
      }
      const ttl: OpenAIReservationCacheWriteTtl = rawTtl === "12h" ? "12h" : "30m";

      // Resolve Standard catalog rates server-side so callers cannot supply lower rates.
      const rateSnapshot = snapshotOpenAIModelRates(profile);
      const rateSnapshotJson = yield* encodeRateSnapshotEffect(rateSnapshot).pipe(
        Effect.mapError(
          (cause) =>
            new OpenAIGateError({
              code: "invalid_request",
              detail: "Invalid OpenAI model rate snapshot.",
              cause,
            }),
        ),
      );

      yield* flushPendingSettlements().pipe(
        Effect.mapError((cause) =>
          mapAccountingError(
            "Could not flush pending OpenAI API settlements before reserve.",
            cause,
          ),
        ),
      );

      const feedGrant = grantFeed ? yield* grantFeed : null;
      return yield* serverSettings
        .withSettingsSnapshot((settings) =>
          sql.withTransaction(
            Effect.gen(function* () {
              const nowMs = yield* Clock.currentTimeMillis;
              const policy = settings.openaiApiBudget;
              const policyFingerprint = formatOpenAIBudgetPolicyFingerprint(policy);
              const period = resolveUtcMonthlyBillingPeriod(nowMs, policy.billingPeriodAnchorDay);

              yield* recoverOrphanedReservationsInTx(nowMs, period.endMs);

              const [existing] = yield* sql<{ readonly request_id: string }>`
                SELECT request_id
                FROM openai_api_accounting_requests
                WHERE request_id = ${requestId}
              `;
              if (existing) {
                return yield* new OpenAIGateError({
                  code: "duplicate_reservation_conflict",
                  detail: `OpenAI accounting reservation '${requestId}' already exists.`,
                });
              }

              const [aggregateRow] = yield* queryAggregateInPeriod(
                nowMs,
                period.startMs,
                period.endMs,
                false,
              );
              const currentSnapshot = buildSpendSnapshot({
                nowMs,
                policy,
                aggregate: aggregateRow ?? {
                  settled_micro_usd: 0,
                  active_reserved_micro_usd: 0,
                  unresolved_hold_micro_usd: 0,
                  active_slots: 0,
                  unresolved_count: 0,
                },
              });

              if (
                request.expectedPolicyFingerprint !== undefined &&
                request.expectedPolicyFingerprint !== policyFingerprint
              ) {
                return yield* new OpenAIGateError({
                  code: "stale_policy",
                  detail:
                    "OpenAI API budget settings changed before dispatch. Refresh policy and retry.",
                  snapshot: currentSnapshot,
                });
              }

              if (policy.monthlySpendLimitMicroUsd === 0) {
                return yield* new OpenAIGateError({
                  code: "budget_unconfigured_zero_cap",
                  detail:
                    "OpenAI API spending is blocked because the local monthly spend cap is $0.00. Configure a positive cap in Settings before generating.",
                  snapshot: currentSnapshot,
                });
              }

              if (currentSnapshot.activeConcurrentRequests >= policy.maxConcurrentRequests) {
                return yield* new OpenAIGateError({
                  code: "concurrency_limit_exceeded",
                  detail: `OpenAI API concurrency limit reached (${currentSnapshot.activeConcurrentRequests}/${policy.maxConcurrentRequests} active requests).`,
                  snapshot: currentSnapshot,
                });
              }

              const enforcedMaxOutputTokens = Math.min(
                request.requestedMaxOutputTokens ?? policy.maxOutputTokens,
                policy.maxOutputTokens,
                profile.maxOutputTokens,
              );

              const upperBound = calculateOpenAIReservationUpperBound({
                rates: rateSnapshot,
                countedInputTokens: request.countedInputTokens,
                maxOutputTokens: enforcedMaxOutputTokens,
                worstCaseCacheWriteTtl: ttl,
              });

              if (
                currentSnapshot.totalCommittedMicroUsd + upperBound.totalMicroUsd >
                policy.monthlySpendLimitMicroUsd
              ) {
                return yield* new OpenAIGateError({
                  code: "spend_limit_exceeded",
                  detail: `OpenAI API local spend cap would be exceeded: committed ${microUsdToUsd(currentSnapshot.totalCommittedMicroUsd).toFixed(6)} USD + reserved ${microUsdToUsd(upperBound.totalMicroUsd).toFixed(6)} USD > limit ${microUsdToUsd(policy.monthlySpendLimitMicroUsd).toFixed(6)} USD.`,
                  snapshot: currentSnapshot,
                });
              }

              const attr = request.attribution;
              if (
                network.role === "coordinator" &&
                request.requirePromotionalOnly &&
                !policy.promotionalOnly
              ) {
                return yield* new OpenAIGateError({
                  code: "stale_policy",
                  detail: "The shared budget must also enforce promotional credits only.",
                });
              }
              if (policy.promotionalOnly) {
                const grant = yield* grantSnapshot(
                  sql,
                  grantFeed ? feedGrant : (policy.promotionalGrant ?? null),
                  grantFeed !== undefined,
                  true,
                  nowMs,
                  false,
                );
                const error = checkOpenAIGrant(
                  grant,
                  attr?.openaiOrganizationId,
                  upperBound.totalMicroUsd,
                );
                if (error) return yield* error;
              }
              const logicalStep =
                typeof attr?.logicalStep === "number" &&
                Number.isInteger(attr.logicalStep) &&
                attr.logicalStep >= 0
                  ? attr.logicalStep
                  : null;

              yield* sql`
                INSERT INTO openai_api_accounting_requests (
                  request_id,
                  scope,
                  status,
                  slot_active,
                  owner_boot_id,
                  provider_instance_id,
                  model_id,
                  openai_organization_id,
                  openai_project_id,
                  ec_project_id,
                  thread_id,
                  agent_id,
                  parent_thread_id,
                  run_attempt_id,
                  logical_step,
                  policy_fingerprint,
                  policy_limit_micro_usd,
                  policy_max_concurrency,
                  enforced_max_output_tokens,
                  anchor_day,
                  period_start_ms,
                  period_end_ms,
                  hold_until_ms,
                  counted_input_tokens,
                  worst_case_cache_write_ttl,
                  rate_snapshot_json,
                  reserved_upper_bound_micro_usd,
                  reserved_at_ms,
                  updated_at_ms
                ) VALUES (
                  ${requestId},
                  'application',
                  'reserved',
                  1,
                  ${bootId},
                  ${request.instanceId},
                  ${profile.id},
                  ${normalizeOptionalId(attr?.openaiOrganizationId)},
                  ${normalizeOptionalId(attr?.openaiProjectId)},
                  ${normalizeOptionalId(attr?.ecProjectId)},
                  ${normalizeOptionalId(attr?.threadId)},
                  ${normalizeOptionalId(attr?.agentId)},
                  ${normalizeOptionalId(attr?.parentThreadId)},
                  ${normalizeOptionalId(attr?.runAttemptId)},
                  ${logicalStep},
                  ${policyFingerprint},
                  ${policy.monthlySpendLimitMicroUsd},
                  ${policy.maxConcurrentRequests},
                  ${enforcedMaxOutputTokens},
                  ${period.anchorDay},
                  ${period.startMs},
                  ${period.endMs},
                  ${period.endMs},
                  ${request.countedInputTokens},
                  ${ttl},
                  ${rateSnapshotJson},
                  ${upperBound.totalMicroUsd},
                  ${nowMs},
                  ${nowMs}
                )
              `;

              return {
                requestId,
                reservedUpperBoundMicroUsd: upperBound.totalMicroUsd,
                enforcedMaxOutputTokens,
                countedInputTokens: request.countedInputTokens,
                worstCaseCacheWriteTtl: ttl,
                periodStartAt: period.startAt,
                periodEndAt: period.endAt,
                periodStartMs: period.startMs,
                periodEndMs: period.endMs,
                policyFingerprint,
                promotionalOnly: policy.promotionalOnly === true,
                rateSnapshot,
                status: "reserved",
              } satisfies OpenAIReservation;
            }),
          ),
        )
        .pipe(
          Effect.tap(() => signalCommittedChange),
          Effect.mapError((cause) =>
            mapAccountingError("Could not reserve OpenAI API spend and concurrency slot.", cause),
          ),
        );
    },
  );

  const settle: OpenAIAccountingService["settle"] = Effect.fn("OpenAIAccounting.settle")(function* (
    id: OpenAIRequestId,
    outcome: OpenAISettlement,
  ) {
    const requestId = id.trim();
    if (requestId.length === 0) {
      return yield* new OpenAIGateError({
        code: "invalid_request",
        detail: "OpenAI accounting settlement requires a non-empty requestId.",
      });
    }

    const changed = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const nowMs = yield* Clock.currentTimeMillis;
          return yield* applySettlementInTx(requestId, outcome, nowMs);
        }),
      )
      .pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            pendingSettlements.delete(requestId);
          }),
        ),
        Effect.tapError((cause) =>
          Effect.sync(() => {
            if (isOpenAIGateError(cause) && cause.code !== "accounting_unavailable") {
              return;
            }
            const fallbackOutcome: OpenAISettlement =
              outcome.kind === "settled"
                ? {
                    kind: "unresolved_hold",
                    reason: "ambiguous_error",
                    responseId: outcome.responseId,
                    observedUsage: outcome.usage,
                    detail:
                      "Primary settlement failed transiently; held conservatively until storage recovered.",
                    settledAtMs: outcome.settledAtMs,
                  }
                : outcome;
            const prior = pendingSettlements.get(requestId);
            if (
              !prior ||
              prior.kind === "released_unsent" ||
              fallbackOutcome.kind !== "released_unsent"
            ) {
              pendingSettlements.set(requestId, fallbackOutcome);
            }
          }),
        ),
        Effect.mapError((cause) =>
          mapAccountingError("Could not settle OpenAI API accounting reservation.", cause),
        ),
      );

    if (changed) {
      yield* signalCommittedChange;
    }

    if (pendingSettlements.size > 0) {
      yield* flushPendingSettlements(requestId).pipe(Effect.ignore);
    }
  });

  const snapshot: OpenAIAccountingService["snapshot"] = Effect.fn("OpenAIAccounting.snapshot")(
    function* (scope?: OpenAIBudgetScope) {
      if (pendingSettlements.size > 0) {
        yield* flushPendingSettlements().pipe(Effect.ignore);
      }
      return yield* Effect.gen(function* () {
        const nowMs = scope?.nowMs ?? (yield* Clock.currentTimeMillis);
        const settings = yield* serverSettings.getSettings;
        const policy = settings.openaiApiBudget;
        const grant = yield* grantSnapshot(
          sql,
          grantFeed ? yield* grantFeed : (policy.promotionalGrant ?? null),
          grantFeed !== undefined,
          policy.promotionalOnly === true,
          nowMs,
          true,
        );
        const period = resolveUtcMonthlyBillingPeriod(nowMs, policy.billingPeriodAnchorDay);
        const [aggregateRow] = yield* queryAggregateInPeriod(
          nowMs,
          period.startMs,
          period.endMs,
          true,
        );
        const budget = buildSpendSnapshot({
          nowMs,
          policy,
          aggregate: aggregateRow ?? {
            settled_micro_usd: 0,
            active_reserved_micro_usd: 0,
            unresolved_hold_micro_usd: 0,
            active_slots: 0,
            unresolved_count: 0,
          },
        });
        return yield* Shared.readSharedBudget(network, grant ? { ...budget, grant } : budget);
      }).pipe(
        Effect.mapError((cause) =>
          mapAccountingError("Could not read OpenAI API spend snapshot.", cause),
        ),
      );
    },
  );

  const scan: OpenAIAccountingService["scan"] = Effect.fn("OpenAIAccounting.scan")(
    function* (input) {
      const sinceMs = Math.max(input.windowStartMs, input.retentionCutoffMs);
      const rows = yield* sql<SettledScanRow>`
      SELECT
        response_id,
        model_id,
        provider_instance_id,
        thread_id,
        reserved_at_ms,
        settled_at_ms,
        uncached_input_tokens,
        cached_input_tokens,
        cache_write_tokens,
        output_tokens,
        reasoning_tokens,
        input_cost_micro_usd,
        cache_read_cost_micro_usd,
        cache_write_cost_micro_usd,
        output_cost_micro_usd,
        cache_savings_micro_usd
      FROM openai_api_accounting_requests
      WHERE status = 'settled'
        AND response_id IS NOT NULL
        AND COALESCE(settled_at_ms, reserved_at_ms) >= ${sinceMs}
      ORDER BY COALESCE(settled_at_ms, reserved_at_ms) ASC, request_id ASC
    `.pipe(
        NodeSqliteClient.readOnly,
        Effect.mapError(
          (cause) =>
            new UsageReadError({
              reason: "scanFailed",
              detail: "Could not read local OpenAI API accounting records.",
              cause,
            }),
        ),
      );

      if (rows.length === 0) return [];

      const records: Array<UsageRecord> = rows.map((row) => ({
        provider: "openai",
        timestampMs: row.settled_at_ms ?? row.reserved_at_ms,
        model: row.model_id,
        sessionId: row.thread_id ?? row.provider_instance_id,
        totals: {
          uncachedInputTokens: Number(row.uncached_input_tokens),
          cachedInputTokens: Number(row.cached_input_tokens),
          cacheCreationTokens: Number(row.cache_write_tokens),
          outputTokens: Number(row.output_tokens),
          reasoningTokens: Number(row.reasoning_tokens),
        },
        reportedCostUsd: null,
        estimatedCategoryCostUsd: {
          input: microUsdToUsd(Number(row.input_cost_micro_usd)),
          cacheRead: microUsdToUsd(Number(row.cache_read_cost_micro_usd)),
          cacheWrite: microUsdToUsd(Number(row.cache_write_cost_micro_usd)),
          output: microUsdToUsd(Number(row.output_cost_micro_usd)),
        },
        estimatedCacheSavingsUsd: microUsdToUsd(Number(row.cache_savings_micro_usd)),
        speed: "standard",
        dedupeKey: `openai:response:${row.response_id}`,
      }));

      return [
        {
          dir: "accounting:openai",
          volumeId: "accounting:openai",
          status: "ok",
          files: [{ path: "accounting:openai", records }],
        } satisfies ProviderUsageScan,
      ];
    },
  );

  const listAttribution: OpenAIAccountingService["listAttribution"] = Effect.fn(
    "OpenAIAccounting.listAttribution",
  )(function* (filter?: OpenAIAttributionFilter) {
    const ecProjectId = filter?.ecProjectId ?? null;
    const threadId = filter?.threadId ?? null;
    const agentId = filter?.agentId ?? null;
    const parentThreadId = filter?.parentThreadId ?? null;
    const providerInstanceId = filter?.providerInstanceId ?? null;
    const sinceMs = filter?.sinceMs ?? null;
    const untilMs = filter?.untilMs ?? null;

    const rows = yield* sql<AttributionRow>`
      SELECT
        ec_project_id,
        thread_id,
        agent_id,
        parent_thread_id,
        provider_instance_id,
        model_id,
        COALESCE(SUM(CASE WHEN status = 'settled' THEN input_tokens ELSE 0 END), 0) AS input_tokens,
        COALESCE(SUM(CASE WHEN status = 'settled' THEN uncached_input_tokens ELSE 0 END), 0) AS uncached_input_tokens,
        COALESCE(SUM(CASE WHEN status = 'settled' THEN cached_input_tokens ELSE 0 END), 0) AS cached_input_tokens,
        COALESCE(SUM(CASE WHEN status = 'settled' THEN cache_write_tokens ELSE 0 END), 0) AS cache_write_tokens,
        COALESCE(SUM(CASE WHEN status = 'settled' THEN output_tokens ELSE 0 END), 0) AS output_tokens,
        COALESCE(SUM(CASE WHEN status = 'settled' THEN reasoning_tokens ELSE 0 END), 0) AS reasoning_tokens,
        COALESCE(SUM(CASE WHEN status = 'settled' THEN actual_cost_micro_usd ELSE 0 END), 0) AS settled_cost_micro_usd,
        COALESCE(SUM(CASE WHEN status = 'reserved' AND owner_boot_id = ${bootId} THEN reserved_upper_bound_micro_usd ELSE 0 END), 0) AS active_reserved_micro_usd,
        COALESCE(SUM(CASE
          WHEN status = 'unresolved_hold' THEN hold_micro_usd
          WHEN status = 'reserved' AND owner_boot_id != ${bootId} THEN reserved_upper_bound_micro_usd
          ELSE 0
        END), 0) AS unresolved_hold_micro_usd,
        COALESCE(SUM(CASE WHEN status = 'settled' THEN 1 ELSE 0 END), 0) AS settled_request_count,
        COALESCE(SUM(CASE
          WHEN status = 'unresolved_hold' OR (status = 'reserved' AND owner_boot_id != ${bootId})
          THEN 1
          ELSE 0
        END), 0) AS unresolved_request_count,
        COALESCE(SUM(CASE WHEN status = 'reserved' AND owner_boot_id = ${bootId} THEN 1 ELSE 0 END), 0) AS active_request_count
      FROM openai_api_accounting_requests
      WHERE scope = 'application'
        AND status != 'released'
        AND (${ecProjectId} IS NULL OR ec_project_id = ${ecProjectId})
        AND (${threadId} IS NULL OR thread_id = ${threadId})
        AND (${agentId} IS NULL OR agent_id = ${agentId})
        AND (${parentThreadId} IS NULL OR parent_thread_id = ${parentThreadId})
        AND (${providerInstanceId} IS NULL OR provider_instance_id = ${providerInstanceId})
        AND (${sinceMs} IS NULL OR reserved_at_ms >= ${sinceMs})
        AND (${untilMs} IS NULL OR reserved_at_ms < ${untilMs})
      GROUP BY
        ec_project_id,
        thread_id,
        agent_id,
        parent_thread_id,
        provider_instance_id,
        model_id
      ORDER BY
        ec_project_id ASC,
        thread_id ASC,
        agent_id ASC,
        provider_instance_id ASC,
        model_id ASC
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError((cause) =>
        mapAccountingError("Could not read OpenAI API attribution summary.", cause),
      ),
    );

    return rows.map((row): OpenAIAttributionSummary => ({
      ecProjectId: row.ec_project_id,
      threadId: row.thread_id,
      agentId: row.agent_id,
      parentThreadId: row.parent_thread_id,
      providerInstanceId: ProviderInstanceId.make(row.provider_instance_id),
      modelId: row.model_id,
      inputTokens: Number(row.input_tokens),
      uncachedInputTokens: Number(row.uncached_input_tokens),
      cachedInputTokens: Number(row.cached_input_tokens),
      cacheWriteTokens: Number(row.cache_write_tokens),
      outputTokens: Number(row.output_tokens),
      reasoningTokens: Number(row.reasoning_tokens),
      settledCostMicroUsd: Number(row.settled_cost_micro_usd),
      activeReservedMicroUsd: Number(row.active_reserved_micro_usd),
      unresolvedHoldMicroUsd: Number(row.unresolved_hold_micro_usd),
      settledRequestCount: Number(row.settled_request_count),
      unresolvedRequestCount: Number(row.unresolved_request_count),
      activeRequestCount: Number(row.active_request_count),
    }));
  });

  const readSnapshotForPublish = snapshot();

  const hasUnseededSubscriber = () => {
    for (const subscriber of subscribers) {
      if (subscriber.lastDelivered === undefined) {
        return true;
      }
    }
    return false;
  };

  const retryBackoffMs = () =>
    Math.min(
      PUBLISH_RETRY_MAX_BACKOFF_MS,
      PUBLISH_RETRY_INITIAL_BACKOFF_MS *
        2 ** Math.min(Math.max(0, consecutiveReadFailures - 1), 10),
    );

  const deliverToSubscribers = (next: OpenAISpendSnapshot, readSeq: number) => {
    lastPublished = {
      snapshot: next,
      seq: readSeq,
      periodEndMs: Math.min(
        next.periodEndMs,
        nextGrantCheck(next.grant, Date.parse(next.checkedAt)),
        network.role === "member" ||
          (network.role === "coordinator" && next.activeConcurrentRequests > 0)
          ? Date.parse(next.checkedAt) + 30_000
          : Infinity,
      ),
    };
    lastPolicyFingerprint = next.policyFingerprint;
    consecutiveReadFailures = 0;
    for (const subscriber of subscribers) {
      if (
        subscriber.lastDelivered === undefined ||
        !areOpenAISpendSnapshotsEquivalent(subscriber.lastDelivered, next)
      ) {
        subscriber.lastDelivered = next;
        Queue.offerUnsafe(subscriber.queue, next);
      }
    }
  };

  const publishLatest = Effect.gen(function* () {
    const seqBeforeRead = commitSeq;
    return yield* readSnapshotForPublish.pipe(
      Effect.tap((next) =>
        Effect.sync(() => {
          deliverToSubscribers(next, seqBeforeRead);
        }),
      ),
      Effect.as(true),
      Effect.catchCause((cause) =>
        Effect.sync(() => {
          consecutiveReadFailures += 1;
        }).pipe(
          Effect.andThen(
            Effect.logWarning("OpenAI accounting budget publish read failed", { cause }),
          ),
          Effect.as(false),
        ),
      ),
    );
  });

  const stopPublisherLocked = Effect.gen(function* () {
    const scope = publisherScope;
    publisherScope = null;
    lastPublished = undefined;
    lastPolicyFingerprint = undefined;
    consecutiveReadFailures = 0;
    yield* Queue.clear(triggerQueue).pipe(Effect.ignore);
    if (scope !== null) {
      yield* Scope.close(scope, Exit.void).pipe(Effect.ignore);
    }
  });

  const startPublisherLocked = Effect.gen(function* () {
    if (serviceClosed || publisherScope !== null || subscribers.size === 0) {
      return;
    }
    const scope = yield* Scope.make();
    publisherScope = scope;

    // Subscribe to settings changes before initial publish so policy edits during attach are buffered.
    const settingsChanges = yield* serverSettings.subscribeChanges.pipe(Scope.provide(scope));
    yield* publishLatest;

    // Watch budget policy changes only; unrelated server settings edits do not read SQLite.
    yield* settingsChanges.pipe(
      Stream.runForEach((nextSettings) =>
        Effect.sync(() => {
          const nextFingerprint = formatOpenAIBudgetPolicyFingerprint(nextSettings.openaiApiBudget);
          if (lastPolicyFingerprint === undefined || nextFingerprint !== lastPolicyFingerprint) {
            lastPolicyFingerprint = nextFingerprint;
            commitSeq += 1;
            if (!serviceClosed && subscribers.size > 0) {
              Queue.offerUnsafe(triggerQueue, undefined);
            }
          }
        }),
      ),
      Effect.ignoreCause({ log: true }),
      Effect.forkIn(scope, { startImmediately: true }),
    );

    // Coalesced commit, UTC rollover, and bounded interruptible retry loop while subscribers exist.
    yield* Effect.gen(function* () {
      while (true) {
        const nowMs = yield* Clock.currentTimeMillis;
        const needsImmediatePublish =
          consecutiveReadFailures === 0 &&
          (lastPublished === undefined ||
            lastPublished.seq < commitSeq ||
            nowMs >= lastPublished.periodEndMs ||
            hasUnseededSubscriber());

        if (!needsImmediatePublish) {
          if (consecutiveReadFailures > 0) {
            const backoffMs = retryBackoffMs();
            yield* Effect.raceFirst(
              Queue.take(triggerQueue).pipe(Effect.asVoid),
              Effect.sleep(Duration.millis(backoffMs)),
            );
          } else if (lastPublished === undefined) {
            yield* Queue.take(triggerQueue);
          } else {
            const remainingMs = lastPublished.periodEndMs - nowMs;
            if (remainingMs > 0) {
              const sleepMs = Math.min(remainingMs, MAX_ROLLOVER_SLEEP_MS);
              const wokenByTrigger = yield* Effect.raceFirst(
                Queue.take(triggerQueue).pipe(Effect.as(true)),
                Effect.sleep(Duration.millis(sleepMs)).pipe(Effect.as(false)),
              );
              if (!wokenByTrigger) {
                const afterSleepMs = yield* Clock.currentTimeMillis;
                if (afterSleepMs < lastPublished.periodEndMs) {
                  continue;
                }
              }
            }
          }
        }

        const checkMs = yield* Clock.currentTimeMillis;
        const shouldRead =
          consecutiveReadFailures > 0 ||
          lastPublished === undefined ||
          lastPublished.seq < commitSeq ||
          checkMs >= lastPublished.periodEndMs ||
          hasUnseededSubscriber();
        if (!shouldRead) {
          continue;
        }

        yield* Queue.clear(triggerQueue).pipe(Effect.ignore);
        yield* publishLatest;
      }
    }).pipe(Effect.ignoreCause({ log: true }), Effect.forkIn(scope, { startImmediately: true }));
  });

  if (serviceScope !== undefined) {
    yield* Scope.addFinalizer(
      serviceScope,
      lifecycleSemaphore.withPermits(1)(
        Effect.gen(function* () {
          serviceClosed = true;
          const activeSubscribers = Array.from(subscribers);
          subscribers.clear();
          yield* stopPublisherLocked;
          for (const subscriber of activeSubscribers) {
            yield* Queue.shutdown(subscriber.queue).pipe(Effect.ignore);
          }
        }),
      ),
    );
  }

  const budgetChanges: Stream.Stream<OpenAISpendSnapshot> = Stream.unwrap(
    Effect.acquireRelease(
      Effect.gen(function* () {
        const queue = yield* Queue.sliding<OpenAISpendSnapshot>(1);
        const subscriber: BudgetSubscriber = {
          queue,
          lastDelivered: undefined,
        };
        yield* lifecycleSemaphore.withPermits(1)(
          Effect.gen(function* () {
            if (serviceClosed) {
              yield* Queue.shutdown(queue);
              return;
            }
            const nowMs = yield* Clock.currentTimeMillis;
            subscribers.add(subscriber);
            if (publisherScope === null) {
              yield* startPublisherLocked;
            } else if (
              lastPublished !== undefined &&
              lastPublished.seq === commitSeq &&
              consecutiveReadFailures === 0 &&
              nowMs < lastPublished.periodEndMs
            ) {
              subscriber.lastDelivered = lastPublished.snapshot;
              Queue.offerUnsafe(subscriber.queue, lastPublished.snapshot);
            } else {
              Queue.offerUnsafe(triggerQueue, undefined);
            }
          }),
        );
        return subscriber;
      }),
      (subscriber) =>
        Effect.gen(function* () {
          subscribers.delete(subscriber);
          yield* Queue.shutdown(subscriber.queue).pipe(Effect.ignore);
          yield* lifecycleSemaphore.withPermits(1)(
            Effect.gen(function* () {
              if (subscribers.size === 0) {
                yield* stopPublisherLocked;
              }
            }),
          );
        }),
    ).pipe(Effect.map((subscriber) => Stream.fromQueue(subscriber.queue))),
  );

  return Shared.coordinate(
    network,
    OpenAIAccounting.of({
      reserve,
      settle,
      snapshot,
      budgetChanges,
      scan,
      listAttribution,
    }),
    signalCommittedChange,
  );
});

export const layerLive = Layer.effect(
  OpenAIAccounting,
  Effect.gen(function* () {
    const network = yield* Shared.SharedBudgetNetwork;
    const path = yield* Config.option(Config.String("ECCODE_OPENAI_GRANT_FILE")).pipe(Effect.orDie);
    const grantFeed = Option.isSome(path) ? yield* makeGrantFeed(path.value) : undefined;
    return yield* make({ network, grantFeed });
  }),
).pipe(Layer.provide(Shared.layer));

export const layer: Layer.Layer<
  OpenAIAccounting,
  never,
  SqlClient.SqlClient | ServerSettings.ServerSettingsService
> = Layer.effect(OpenAIAccounting, make());

export const layerWithOptions = (
  options?: MakeOpenAIAccountingOptions,
): Layer.Layer<
  OpenAIAccounting,
  never,
  SqlClient.SqlClient | ServerSettings.ServerSettingsService
> => Layer.effect(OpenAIAccounting, make(options));
