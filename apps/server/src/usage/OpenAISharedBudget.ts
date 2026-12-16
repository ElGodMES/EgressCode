// Constant-time comparison for the dedicated coordinator credential.
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import { OpenAISharedBudgetSnapshot, ProviderInstanceId } from "@egresscode/contracts";
import {
  OpenAIAccounting,
  OpenAIGateError,
  OpenAIGateErrorCode,
  OpenAIReservationCacheWriteTtl,
  type OpenAIAccountingService,
  type OpenAIRequestQuote,
  type OpenAIReservation,
  type OpenAISettlement,
  type OpenAISpendSnapshot,
} from "@egresscode/provider-openai/server";
import * as ByteSize from "effect/ByteSize";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  FetchHttpClient,
  HttpBody,
  HttpClient,
  HttpIncomingMessage,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";

const endpoint = "/api/openai/shared-budget";
const hash = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");
const token = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const configSchema = Schema.Union([
  Schema.Struct({ role: Schema.Literal("coordinator"), token }),
  Schema.Struct({
    role: Schema.Literal("member"),
    token,
    origin: Schema.String,
    memberId: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,64}$/)),
  }),
]);
const count = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100_000_000 }));
const usage = Schema.Struct({
  inputTokens: count,
  cachedInputTokens: Schema.optional(count),
  cacheWriteTokens: Schema.optional(count),
  cacheWrite30mTokens: Schema.optional(count),
  cacheWrite12hTokens: Schema.optional(count),
  outputTokens: count,
  reasoningTokens: Schema.optional(count),
});
const command = Schema.Union([
  Schema.Struct({ action: Schema.Literal("snapshot") }),
  Schema.Struct({
    action: Schema.Literal("reserve"),
    id: token,
    requirePromotionalOnly: Schema.Boolean,
    modelId: Schema.String.check(Schema.isMaxLength(128)),
    countedInputTokens: count,
    requestedMaxOutputTokens: count,
    worstCaseCacheWriteTtl: OpenAIReservationCacheWriteTtl,
    organizationId: Schema.NullOr(Schema.String.check(Schema.isMaxLength(160))),
  }),
  Schema.Struct({
    action: Schema.Literal("settle"),
    id: token,
    outcome: Schema.Union([
      Schema.Struct({ kind: Schema.Literal("released_unsent") }),
      Schema.Struct({ kind: Schema.Literal("settled"), usage }),
      Schema.Struct({
        kind: Schema.Literal("unresolved_hold"),
        observedUsage: Schema.optional(usage),
      }),
    ]),
  }),
]);
type Command = typeof command.Type;
const reply = Schema.Union([
  Schema.Struct({ action: Schema.Literal("snapshot"), budget: OpenAISharedBudgetSnapshot }),
  Schema.Struct({ action: Schema.Literal("reserve"), outputTokens: count }),
  Schema.Struct({ action: Schema.Literal("settle") }),
  Schema.Struct({ action: Schema.Literal("refused"), code: OpenAIGateErrorCode }),
]);
type Reply = typeof reply.Type;

export type Network =
  | { readonly role: "local" }
  | {
      readonly role: "coordinator";
      readonly accepts: (authorization: string | undefined) => boolean;
    }
  | {
      readonly role: "member";
      readonly memberId: string;
      readonly call: (input: Command) => Effect.Effect<Reply, OpenAIGateError>;
    };

export class SharedBudgetNetwork extends Context.Service<SharedBudgetNetwork, Network>()(
  "ec/usage/OpenAISharedBudget/SharedBudgetNetwork",
) {}

const unavailable = () =>
  new OpenAIGateError({
    code: "accounting_unavailable",
    detail:
      "Cannot reach the shared OpenAI API budget. Check the coordinator and server configuration.",
  });

export function configureNetwork(
  config: typeof configSchema.Type,
  client: HttpClient.HttpClient,
): Network {
  const authorization = "Bearer " + config.token;
  if (config.role === "coordinator") {
    const expected = Buffer.from(hash(authorization));
    return {
      role: "coordinator",
      accepts: (value) =>
        value !== undefined && NodeCrypto.timingSafeEqual(expected, Buffer.from(hash(value))),
    };
  }
  const url = new URL(config.origin);
  if (
    url.origin !== config.origin ||
    (url.protocol !== "https:" &&
      !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
  ) {
    throw new Error("The shared budget needs an HTTPS origin or local loopback.");
  }
  return {
    role: "member",
    memberId: config.memberId,
    call: Effect.fn("OpenAISharedBudget.call")(function* (input: Command) {
      const result = yield* client
        .post(url.origin + endpoint, {
          headers: { authorization },
          body: HttpBody.jsonUnsafe(input),
        })
        .pipe(
          Effect.provideService(FetchHttpClient.RequestInit, {
            redirect: "error",
            credentials: "omit",
          }),
          Effect.filterOrFail((response) => response.status === 200, unavailable),
          Effect.flatMap((response) => response.json),
          Effect.flatMap(Schema.decodeUnknownEffect(reply)),
          Effect.timeout("5 seconds"),
          Effect.mapError(unavailable),
        );
      if (result.action === "refused") {
        return yield* new OpenAIGateError({
          code: result.code,
          detail:
            "The shared OpenAI API budget rejected this request. Check the coordinator's spending limits and grant.",
        });
      }
      if (result.action !== input.action) return yield* unavailable();
      return result;
    }),
  };
}

export const layer = Layer.effect(
  SharedBudgetNetwork,
  Effect.gen(function* () {
    const path = yield* Config.option(Config.String("ECCODE_OPENAI_BUDGET_FILE")).pipe(
      Effect.orDie,
    );
    if (Option.isNone(path)) return { role: "local" } as const;
    const client = yield* HttpClient.HttpClient;
    const files = yield* FileSystem.FileSystem;
    return yield* files.readFileString(path.value).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(configSchema))),
      Effect.flatMap((config) =>
        Effect.try({ try: () => configureNetwork(config, client), catch: unavailable }),
      ),
      Effect.catch(() =>
        Effect.logError("Invalid ECCODE_OPENAI_BUDGET_FILE. OpenAI generation is blocked.").pipe(
          Effect.as<Network>({
            role: "member",
            memberId: "",
            call: () => Effect.fail(unavailable()),
          }),
        ),
      ),
    );
  }),
);

function sharedSnapshot(snapshot: OpenAISpendSnapshot): OpenAISharedBudgetSnapshot {
  return {
    role: "coordinator",
    available: true,
    monthlySpendLimitMicroUsd: snapshot.monthlySpendLimitMicroUsd,
    totalCommittedMicroUsd: snapshot.totalCommittedMicroUsd,
    remainingMicroUsd: snapshot.remainingMicroUsd,
    ...(snapshot.grant && { grant: snapshot.grant }),
  };
}

export const handle = Effect.fn("OpenAISharedBudget.handle")(function* (
  accounting: OpenAIAccountingService,
  input: Command,
) {
  if (input.action === "snapshot") {
    return {
      action: "snapshot",
      budget: sharedSnapshot(yield* accounting.snapshot()),
    } satisfies Reply;
  }
  const requestId = "shared:" + input.id;
  if (input.action === "reserve") {
    const held = yield* accounting.reserve({
      requestId,
      instanceId: ProviderInstanceId.make("openai-shared"),
      requirePromotionalOnly: input.requirePromotionalOnly,
      modelId: input.modelId,
      countedInputTokens: input.countedInputTokens,
      requestedMaxOutputTokens: input.requestedMaxOutputTokens,
      worstCaseCacheWriteTtl: input.worstCaseCacheWriteTtl,
      attribution: { openaiOrganizationId: input.organizationId },
    });
    return { action: "reserve", outputTokens: held.enforcedMaxOutputTokens } satisfies Reply;
  }
  const outcome = input.outcome;
  yield* accounting.settle(
    requestId,
    outcome.kind === "settled"
      ? { ...outcome, responseId: requestId }
      : outcome.kind === "released_unsent"
        ? { ...outcome, reason: "remote_unsent" }
        : { ...outcome, reason: "ambiguous_error" },
  );
  return { action: "settle" } satisfies Reply;
});

export const route = HttpRouter.add(
  "POST",
  endpoint,
  Effect.gen(function* () {
    const network = yield* SharedBudgetNetwork;
    const request = yield* HttpServerRequest.HttpServerRequest;
    if (network.role !== "coordinator" || !network.accepts(request.headers.authorization)) {
      return HttpServerResponse.empty({ status: 404 });
    }
    const input = yield* request.json.pipe(
      Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.kibibytes(8)),
      Effect.flatMap(Schema.decodeUnknownEffect(command)),
    );
    const accounting = yield* OpenAIAccounting;
    const result = yield* handle(accounting, input).pipe(
      Effect.catch((error) => Effect.succeed({ action: "refused", code: error.code })),
    );
    return yield* HttpServerResponse.json(result);
  }).pipe(Effect.orElseSucceed(() => HttpServerResponse.empty({ status: 400 }))),
);

export const readSharedBudget = Effect.fn("OpenAISharedBudget.snapshot")(function* (
  network: Network,
  budget: OpenAISpendSnapshot,
) {
  if (network.role === "local") return budget;
  if (network.role === "coordinator") return { ...budget, sharedBudget: sharedSnapshot(budget) };
  const sharedBudget = yield* network.call({ action: "snapshot" }).pipe(
    Effect.flatMap((result) =>
      result.action === "snapshot" && result.budget.available
        ? Effect.succeed({ ...result.budget, role: "member" as const })
        : Effect.fail(unavailable()),
    ),
    Effect.orElseSucceed(() => ({
      role: "member" as const,
      available: false,
      monthlySpendLimitMicroUsd: 0,
      totalCommittedMicroUsd: 0,
      remainingMicroUsd: 0,
    })),
  );
  return { ...budget, sharedBudget };
});

export function coordinate(
  network: Network,
  local: OpenAIAccountingService,
  signalChanged: Effect.Effect<void>,
): OpenAIAccountingService {
  if (network.role !== "member") return local;
  const idFor = (id: string) => hash(JSON.stringify([network.memberId, id.trim()]));
  return {
    ...local,
    reserve: Effect.fn("OpenAISharedBudget.reserve")(function* (quote: OpenAIRequestQuote) {
      const held = yield* local.reserve(quote);
      const result = yield* network
        .call({
          action: "reserve",
          id: idFor(held.requestId),
          requirePromotionalOnly:
            held.promotionalOnly === true || quote.requirePromotionalOnly === true,
          modelId: held.rateSnapshot.modelId,
          countedInputTokens: held.countedInputTokens,
          requestedMaxOutputTokens: held.enforcedMaxOutputTokens,
          worstCaseCacheWriteTtl: held.worstCaseCacheWriteTtl,
          organizationId: quote.attribution?.openaiOrganizationId ?? null,
        })
        .pipe(
          Effect.filterOrFail(
            (response): response is Extract<Reply, { action: "reserve" }> =>
              response.action === "reserve" && response.outputTokens > 0,
            unavailable,
          ),
          Effect.onError(() =>
            local
              .settle(held.requestId, { kind: "released_unsent", reason: "shared_budget_blocked" })
              .pipe(Effect.ignore),
          ),
        );
      yield* signalChanged;
      return {
        ...held,
        enforcedMaxOutputTokens: Math.min(held.enforcedMaxOutputTokens, result.outputTokens),
      } satisfies OpenAIReservation;
    }),
    settle: Effect.fn("OpenAISharedBudget.settle")(function* (
      id: string,
      outcome: OpenAISettlement,
    ) {
      yield* local.settle(id, outcome);
      yield* network.call({
        action: "settle",
        id: idFor(id),
        outcome:
          outcome.kind === "settled"
            ? { kind: "settled", usage: outcome.usage }
            : outcome.kind === "released_unsent"
              ? { kind: "released_unsent" }
              : { kind: "unresolved_hold", observedUsage: outcome.observedUsage },
      });
      yield* signalChanged;
    }),
  };
}
