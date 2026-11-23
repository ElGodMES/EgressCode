import { describe, expect, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@egresscode/contracts";
import {
  DEVIN_RATE_LIMIT_WINDOW_ID,
  exhaustedUsageWindow,
  USAGE_LIMIT_INSTANCE_SCOPE,
  type UsageLimitBreakerEntry,
} from "@egresscode/shared/usageLimits";
import { devinUsageWindowDetails } from "@egresscode/shared/usageLimitsCopy";

import { devinUsageLimitsFromFailures } from "./devinUsageLimits.ts";

const INSTANCE_ID = ProviderInstanceId.make("acpRegistry_devin");
const NOW_ISO = "2026-11-22T03:09:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);

function entry(scopeKey: string, resetAt: string): UsageLimitBreakerEntry {
  return {
    instanceId: INSTANCE_ID,
    scopeKey,
    resetAt,
    expiresAtMs: Date.parse(resetAt),
  };
}

function devinProvider(usageLimits: ServerProvider["usageLimits"]): ServerProvider {
  return {
    instanceId: INSTANCE_ID,
    driver: ProviderDriverKind.make("acpRegistry"),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated", canLogout: false },
    checkedAt: NOW_ISO,
    models: [],
    slashCommands: [],
    skills: [],
    ...(usageLimits === undefined ? {} : { usageLimits }),
  };
}

describe("devinUsageLimitsFromFailures", () => {
  it("returns an active 0% window when there are no live failures", () => {
    const limits = devinUsageLimitsFromFailures({
      failures: [],
      checkedAt: NOW_ISO,
      nowMs: NOW_MS,
    });
    expect(limits).toEqual({
      checkedAt: NOW_ISO,
      windows: [
        {
          id: DEVIN_RATE_LIMIT_WINDOW_ID,
          kind: "session",
          label: "Rate limit",
          usedPercent: 0,
        },
      ],
    });
    expect(devinUsageWindowDetails(limits.windows[0]!)).toEqual({
      label: "Rate limit",
      description: "Requests are not currently rate limited.",
    });
    expect(exhaustedUsageWindow(devinProvider(limits), NOW_MS, "swe-2-high")).toBeUndefined();
  });

  it("ignores expired failures at or before nowMs", () => {
    const limits = devinUsageLimitsFromFailures({
      failures: [
        entry(USAGE_LIMIT_INSTANCE_SCOPE, "2026-11-22T03:09:00.000Z"),
        entry("model:swe-2-high", "2026-11-22T03:08:00.000Z"),
      ],
      checkedAt: NOW_ISO,
      nowMs: NOW_MS,
    });
    expect(limits.windows).toEqual([
      {
        id: DEVIN_RATE_LIMIT_WINDOW_ID,
        kind: "session",
        label: "Rate limit",
        usedPercent: 0,
      },
    ]);
  });

  it("marks an instance-scoped failure as 100% used across all models", () => {
    const resetAt = "2026-11-22T03:16:00.000Z";
    const limits = devinUsageLimitsFromFailures({
      failures: [entry(USAGE_LIMIT_INSTANCE_SCOPE, resetAt)],
      checkedAt: NOW_ISO,
      nowMs: NOW_MS,
    });
    expect(limits).toEqual({
      checkedAt: NOW_ISO,
      windows: [
        {
          id: DEVIN_RATE_LIMIT_WINDOW_ID,
          kind: "session",
          label: "Rate limit",
          usedPercent: 100,
          resetsAt: resetAt,
        },
      ],
    });
    expect(devinUsageWindowDetails(limits.windows[0]!)).toEqual({
      label: "Rate limit",
      description: "Requests are blocked until the limit resets.",
    });
    expect(exhaustedUsageWindow(devinProvider(limits), NOW_MS, "swe-2-high")).toBeDefined();
    expect(exhaustedUsageWindow(devinProvider(limits), NOW_MS, "other-model")).toBeDefined();
  });

  it("scopes modelIds when only model-scoped failures are active and picks the latest resetAt", () => {
    const earlier = "2026-11-22T03:14:00.000Z";
    const later = "2026-11-22T03:20:00.000Z";
    const limits = devinUsageLimitsFromFailures({
      failures: [entry("model:swe-2-high", earlier), entry("model:gemini-4-neon-high", later)],
      checkedAt: NOW_ISO,
      nowMs: NOW_MS,
    });
    expect(limits.windows).toEqual([
      {
        id: DEVIN_RATE_LIMIT_WINDOW_ID,
        kind: "session",
        label: "Rate limit",
        usedPercent: 100,
        resetsAt: later,
        modelIds: ["gemini-4-neon-high", "swe-2-high"],
      },
    ]);
    const provider = devinProvider(limits);
    expect(exhaustedUsageWindow(provider, NOW_MS, "swe-2-high")).toBeDefined();
    expect(exhaustedUsageWindow(provider, NOW_MS, "gemini-4-neon-high")).toBeDefined();
    expect(exhaustedUsageWindow(provider, NOW_MS, "claude-opus-5-5-medium")).toBeUndefined();
  });

  it("drops modelIds when an instance-scoped failure coexists with model-scoped failures", () => {
    const earlier = "2026-11-22T03:14:00.000Z";
    const later = "2026-11-22T03:20:00.000Z";
    const limits = devinUsageLimitsFromFailures({
      failures: [entry("model:swe-2-high", later), entry(USAGE_LIMIT_INSTANCE_SCOPE, earlier)],
      checkedAt: NOW_ISO,
      nowMs: NOW_MS,
    });
    expect(limits.windows).toEqual([
      {
        id: DEVIN_RATE_LIMIT_WINDOW_ID,
        kind: "session",
        label: "Rate limit",
        usedPercent: 100,
        resetsAt: later,
      },
    ]);
  });
});
