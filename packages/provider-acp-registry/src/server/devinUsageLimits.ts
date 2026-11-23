import type { ServerProviderUsageLimits, ServerProviderUsageWindow } from "@egresscode/contracts";
import { makeUsageLimits } from "@egresscode/provider-core/server/usageLimits";
import {
  DEVIN_RATE_LIMIT_WINDOW_ID,
  USAGE_LIMIT_INSTANCE_SCOPE,
  type UsageLimitBreakerEntry,
} from "@egresscode/shared/usageLimits";

const MODEL_SCOPE_PREFIX = "model:";

export function devinUsageLimitsFromFailures(input: {
  readonly failures: ReadonlyArray<UsageLimitBreakerEntry>;
  readonly checkedAt: string;
  readonly nowMs: number;
}): ServerProviderUsageLimits {
  const active = input.failures.filter((entry) => entry.expiresAtMs > input.nowMs);
  if (active.length === 0) {
    return makeUsageLimits({
      checkedAt: input.checkedAt,
      windows: [
        {
          id: DEVIN_RATE_LIMIT_WINDOW_ID,
          kind: "session",
          label: "Rate limit",
          usedPercent: 0,
        },
      ],
    });
  }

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

  const window: ServerProviderUsageWindow = {
    id: DEVIN_RATE_LIMIT_WINDOW_ID,
    kind: "session",
    label: "Rate limit",
    usedPercent: 100,
    resetsAt: latest.resetAt,
    ...(scopedModelIds === undefined ? {} : { modelIds: scopedModelIds }),
  };

  return makeUsageLimits({
    checkedAt: input.checkedAt,
    windows: [window],
  });
}
