import type { ServerProviderUsageLimits, ServerProviderUsageWindow } from "@egresscode/contracts";
import { makeUsageLimits } from "@egresscode/provider-core/server/usageLimits";
import {
  DEVIN_RATE_LIMIT_WINDOW_ID,
  USAGE_LIMIT_INSTANCE_SCOPE,
  type UsageLimitBreakerEntry,
} from "@egresscode/shared/usageLimits";

const MODEL_SCOPE_PREFIX = "model:";

function activeDevinRateLimitWindow(
  failures: ReadonlyArray<UsageLimitBreakerEntry>,
  nowMs: number,
): ServerProviderUsageWindow | undefined {
  const active = failures.filter((entry) => entry.expiresAtMs > nowMs);
  if (active.length === 0) return undefined;

  let latest = active[0]!;
  let appliesToWholeInstance = false;
  const modelIds = new Set<string>();
  for (const entry of active) {
    if (entry.expiresAtMs > latest.expiresAtMs) {
      latest = entry;
    }
    if (entry.scopeKey.startsWith(MODEL_SCOPE_PREFIX)) {
      const modelId = entry.scopeKey.slice(MODEL_SCOPE_PREFIX.length).trim();
      if (modelId.length > 0) {
        modelIds.add(modelId);
      } else {
        appliesToWholeInstance = true;
      }
    } else if (entry.scopeKey === USAGE_LIMIT_INSTANCE_SCOPE || entry.scopeKey.length > 0) {
      // Instance-scoped or bucket-scoped trips block the whole Devin instance.
      appliesToWholeInstance = true;
    }
  }

  const scopedModelIds =
    !appliesToWholeInstance && modelIds.size > 0 ? [...modelIds].toSorted() : undefined;

  return {
    id: DEVIN_RATE_LIMIT_WINDOW_ID,
    kind: "session",
    label: "Rate limit",
    usedPercent: 100,
    resetsAt: latest.resetAt,
    ...(scopedModelIds === undefined ? {} : { modelIds: scopedModelIds }),
  };
}

export function composeDevinUsageLimits(input: {
  readonly plan: ServerProviderUsageLimits | undefined;
  readonly failures: ReadonlyArray<UsageLimitBreakerEntry>;
  readonly checkedAt: string;
  readonly nowMs: number;
}): ServerProviderUsageLimits | undefined {
  const rateLimitWindow = activeDevinRateLimitWindow(input.failures, input.nowMs);
  const { plan } = input;

  if (rateLimitWindow === undefined) {
    if (plan === undefined) return undefined;
    const planWindows = plan.windows.filter((window) => window.id !== DEVIN_RATE_LIMIT_WINDOW_ID);
    if (planWindows.length === plan.windows.length) return plan;
    return {
      ...plan,
      ...makeUsageLimits({ checkedAt: plan.checkedAt, windows: planWindows }),
    };
  }

  if (plan === undefined) {
    return makeUsageLimits({
      checkedAt: input.checkedAt,
      windows: [rateLimitWindow],
    });
  }

  const planWindows = plan.windows.filter((window) => window.id !== DEVIN_RATE_LIMIT_WINDOW_ID);
  if (plan.unavailable?.reason === "unsupported") {
    const { unavailable: _unavailable, ...planWithoutUnavailable } = plan;
    return {
      ...planWithoutUnavailable,
      ...makeUsageLimits({
        checkedAt: plan.checkedAt,
        windows: [...planWindows, rateLimitWindow],
      }),
    };
  }
  return {
    ...plan,
    ...makeUsageLimits({
      checkedAt: plan.checkedAt,
      windows: [...planWindows, rateLimitWindow],
    }),
  };
}
