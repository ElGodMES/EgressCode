import { OpenAIPromotionalGrant, type OpenAIGrantSnapshot } from "@egresscode/contracts";
import * as NodeSqliteClient from "@egresscode/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

const decodeGrant = Schema.decodeUnknownEffect(Schema.fromJsonString(OpenAIPromotionalGrant));
const manualValidityMs = 24 * 60 * 60 * 1_000;
const feedValidityMs = 15 * 60 * 1_000;

export function nextGrantCheck(grant: OpenAIGrantSnapshot | undefined, nowMs: number) {
  if (!grant) return Infinity;
  if (grant.source === "feed") return nowMs + 30_000;
  if (grant.status !== "active" && grant.status !== "exhausted") return Infinity;
  return Math.min(grant.expiresAtMs, grant.asOfMs + manualValidityMs);
}

export const makeGrantFeed = Effect.fn("OpenAIGrant.makeFeed")(function* (feedPath: string) {
  const files = yield* FileSystem.FileSystem;
  return files.readFileString(feedPath).pipe(
    Effect.flatMap(decodeGrant),
    Effect.orElseSucceed(() => null),
  );
});

export const grantSnapshot = Effect.fn("OpenAIGrant.snapshot")(function* (
  sql: SqlClient.SqlClient,
  grant: OpenAIPromotionalGrant | null,
  fromFeed: boolean,
  promotionalOnly: boolean,
  nowMs: number,
  readOnly: boolean,
) {
  if (!grant && !fromFeed && !promotionalOnly) return undefined;
  const base: OpenAIGrantSnapshot = {
    source: fromFeed ? "feed" : "manual",
    status: fromFeed ? "unavailable" : "missing",
    organizationId: grant?.organizationId ?? "",
    asOfMs: grant?.asOfMs ?? 0,
    expiresAtMs: grant?.expiresAtMs ?? 0,
    remainingMicroUsd: 0,
    noPaidBilling: grant?.noPaidBilling ?? false,
    promotionalOnly,
  };
  if (!grant) return base;
  if (grant.expiresAtMs <= nowMs) return { ...base, status: "expired" } as const;
  if (
    nowMs < grant.asOfMs ||
    nowMs - grant.asOfMs >= (fromFeed ? feedValidityMs : manualValidityMs)
  ) {
    return { ...base, status: "stale" } as const;
  }

  // A grant can span billing months. Include pending work from before the observation, and
  // conservatively count unscoped calls because their default billing organization is unknown.
  const query = sql<{ committed: number }>`
    SELECT COALESCE(SUM(CASE
      WHEN status = 'reserved' THEN reserved_upper_bound_micro_usd
      WHEN status = 'unresolved_hold' AND (reserved_at_ms >= ${grant.asOfMs} OR hold_until_ms > ${grant.asOfMs})
        THEN hold_micro_usd
      WHEN status = 'settled' AND (reserved_at_ms >= ${grant.asOfMs} OR settled_at_ms >= ${grant.asOfMs})
        THEN actual_cost_micro_usd
      ELSE 0 END), 0) AS committed
    FROM openai_api_accounting_requests
    WHERE scope = 'application' AND (openai_organization_id IS NULL OR openai_organization_id = ${grant.organizationId})
  `;
  const [row] = yield* readOnly ? query.pipe(NodeSqliteClient.readOnly) : query;
  const remainingMicroUsd = Math.max(0, grant.balanceMicroUsd - (row?.committed ?? 0));
  return {
    ...base,
    remainingMicroUsd,
    status: remainingMicroUsd === 0 ? "exhausted" : "active",
  } as const;
});
