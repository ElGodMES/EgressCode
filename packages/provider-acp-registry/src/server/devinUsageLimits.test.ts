import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageLimits,
} from "@egresscode/contracts";
import {
  collectLimitAccounts,
  collectProviderUsageLimits,
  DEVIN_RATE_LIMIT_WINDOW_ID,
  exhaustedUsageWindow,
  USAGE_LIMIT_INSTANCE_SCOPE,
  type UsageLimitBreakerEntry,
} from "@egresscode/shared/usageLimits";
import {
  collectLimitNotices,
  devinLimitsPresentation,
  devinUsageWindowDetails,
} from "@egresscode/shared/usageLimitsCopy";

import {
  DEVIN_DAILY_QUOTA_WINDOW_ID,
  DEVIN_DAILY_WINDOW_DURATION_MINS,
  DEVIN_WEEKLY_QUOTA_WINDOW_ID,
  DEVIN_WEEKLY_WINDOW_DURATION_MINS,
} from "./devinPlanUsage.ts";
import { composeDevinUsageLimits } from "./devinUsageLimits.ts";

const INSTANCE_ID = ProviderInstanceId.make("acpRegistry_devin");
const PLAN_CHECKED_AT = "2026-11-22T03:05:00.000Z";
const NOW_ISO = "2026-11-22T03:09:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);

const PLAN_LIMITS: ServerProviderUsageLimits = {
  checkedAt: PLAN_CHECKED_AT,
  credentialFingerprint: "fp-account-a",
  windows: [
    {
      id: DEVIN_DAILY_QUOTA_WINDOW_ID,
      kind: "session",
      label: "Daily",
      usedPercent: 25,
      resetsAt: "2026-11-23T00:00:00.000Z",
      windowDurationMins: DEVIN_DAILY_WINDOW_DURATION_MINS,
    },
    {
      id: DEVIN_WEEKLY_QUOTA_WINDOW_ID,
      kind: "weekly",
      label: "Weekly",
      usedPercent: 100,
      resetsAt: "2026-11-29T00:00:00.000Z",
      windowDurationMins: DEVIN_WEEKLY_WINDOW_DURATION_MINS,
    },
  ],
};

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

describe("composeDevinUsageLimits", () => {
  it("never fabricates a 0% rate-limit window when there is no plan or no active failure", () => {
    expect(
      composeDevinUsageLimits({
        plan: undefined,
        failures: [],
        checkedAt: NOW_ISO,
        nowMs: NOW_MS,
      }),
    ).toBeUndefined();

    expect(
      composeDevinUsageLimits({
        plan: undefined,
        failures: [
          entry(USAGE_LIMIT_INSTANCE_SCOPE, "2026-11-22T03:09:00.000Z"),
          entry("model:swe-2-high", "2026-11-22T03:08:00.000Z"),
        ],
        checkedAt: NOW_ISO,
        nowMs: NOW_MS,
      }),
    ).toBeUndefined();

    const planOnly = composeDevinUsageLimits({
      plan: PLAN_LIMITS,
      failures: [entry("model:swe-2-high", "2026-11-22T03:09:00.000Z")],
      checkedAt: NOW_ISO,
      nowMs: NOW_MS,
    });
    expect(planOnly).toEqual(PLAN_LIMITS);
    expect(exhaustedUsageWindow(devinProvider(planOnly), NOW_MS, "swe-2-high")).toBeUndefined();
  });

  it("composes an instance-scoped active failure without a plan and marks all models blocked", () => {
    const resetAt = "2026-11-22T03:16:00.000Z";
    const limits = composeDevinUsageLimits({
      plan: undefined,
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
    expect(devinUsageWindowDetails(limits!.windows[0]!)).toEqual({
      label: "Rate limit",
      description: "Requests are blocked until the limit resets.",
    });
    expect(exhaustedUsageWindow(devinProvider(limits), NOW_MS, "swe-2-high")).toBeDefined();
    expect(exhaustedUsageWindow(devinProvider(limits), NOW_MS, "other-model")).toBeDefined();
  });

  it("preserves plan fingerprint, percentages, and timestamp alongside model-scoped failures", () => {
    const earlier = "2026-11-22T03:14:00.000Z";
    const later = "2026-11-22T03:20:00.000Z";
    const limits = composeDevinUsageLimits({
      plan: PLAN_LIMITS,
      failures: [entry("model:swe-2-high", earlier), entry("model:gemini-4-neon-high", later)],
      checkedAt: NOW_ISO,
      nowMs: NOW_MS,
    });
    expect(limits).toEqual({
      checkedAt: PLAN_CHECKED_AT,
      credentialFingerprint: "fp-account-a",
      windows: [
        PLAN_LIMITS.windows[0]!,
        {
          id: DEVIN_RATE_LIMIT_WINDOW_ID,
          kind: "session",
          label: "Rate limit",
          usedPercent: 100,
          resetsAt: later,
          modelIds: ["gemini-4-neon-high", "swe-2-high"],
        },
        PLAN_LIMITS.windows[1]!,
      ],
    });
    const provider = devinProvider(limits);
    expect(exhaustedUsageWindow(provider, NOW_MS, "swe-2-high")).toBeDefined();
    expect(exhaustedUsageWindow(provider, NOW_MS, "gemini-4-neon-high")).toBeDefined();
    expect(exhaustedUsageWindow(provider, NOW_MS, "claude-opus-5-5-medium")).toBeUndefined();
    expect(exhaustedUsageWindow(provider, Date.parse(later), "swe-2-high")).toBeUndefined();
  });

  it("drops modelIds when an instance-scoped failure coexists with model-scoped failures", () => {
    const earlier = "2026-11-22T03:14:00.000Z";
    const later = "2026-11-22T03:20:00.000Z";
    const limits = composeDevinUsageLimits({
      plan: PLAN_LIMITS,
      failures: [entry("model:swe-2-high", later), entry(USAGE_LIMIT_INSTANCE_SCOPE, earlier)],
      checkedAt: NOW_ISO,
      nowMs: NOW_MS,
    });
    expect(limits?.windows.find((window) => window.id === DEVIN_RATE_LIMIT_WINDOW_ID)).toEqual({
      id: DEVIN_RATE_LIMIT_WINDOW_ID,
      kind: "session",
      label: "Rate limit",
      usedPercent: 100,
      resetsAt: later,
    });
  });

  it("preserves probeFailed diagnostics alongside active stops while suppressing unsupported until expiry", () => {
    const resetAt = "2026-11-22T03:16:00.000Z";
    const resetMs = Date.parse(resetAt);
    const probeFailedPlan: ServerProviderUsageLimits = {
      checkedAt: PLAN_CHECKED_AT,
      credentialFingerprint: "fp-account-a",
      windows: [],
      unavailable: {
        reason: "probeFailed",
        message: "Devin could not read plan quota.",
      },
    };
    const unsupportedPlan: ServerProviderUsageLimits = {
      checkedAt: PLAN_CHECKED_AT,
      credentialFingerprint: "fp-account-a",
      windows: [],
      unavailable: {
        reason: "unsupported",
      },
    };

    for (const scope of [
      {
        label: "model-scoped",
        failure: entry("model:swe-2-high", resetAt),
        expectedModelIds: ["swe-2-high"],
        blocksOtherModel: false,
      },
      {
        label: "instance-scoped",
        failure: entry(USAGE_LIMIT_INSTANCE_SCOPE, resetAt),
        expectedModelIds: undefined,
        blocksOtherModel: true,
      },
    ] as const) {
      const expectedWindow = {
        id: DEVIN_RATE_LIMIT_WINDOW_ID,
        kind: "session" as const,
        label: "Rate limit",
        usedPercent: 100,
        resetsAt: resetAt,
        ...(scope.expectedModelIds === undefined ? {} : { modelIds: scope.expectedModelIds }),
      };

      const limitedFailed = composeDevinUsageLimits({
        plan: probeFailedPlan,
        failures: [scope.failure],
        checkedAt: NOW_ISO,
        nowMs: NOW_MS,
      });
      expect(limitedFailed, `${scope.label} probeFailed active`).toEqual({
        checkedAt: PLAN_CHECKED_AT,
        credentialFingerprint: "fp-account-a",
        windows: [expectedWindow],
        unavailable: probeFailedPlan.unavailable,
      });

      const failedProvider = devinProvider(limitedFailed);
      expect(exhaustedUsageWindow(failedProvider, NOW_MS, "swe-2-high")).toBeDefined();
      expect(exhaustedUsageWindow(failedProvider, NOW_MS, "other-model") !== undefined).toBe(
        scope.blocksOtherModel,
      );
      expect(exhaustedUsageWindow(failedProvider, resetMs, "swe-2-high")).toBeUndefined();

      const failedPresentation = devinLimitsPresentation(limitedFailed!, NOW_MS);
      expect(failedPresentation.windows).toEqual([]);
      expect(failedPresentation.status?.window.id).toBe(DEVIN_RATE_LIMIT_WINDOW_ID);
      expect(failedPresentation.notice).toBe("Devin could not read plan quota.");

      const envMap = new Map([
        [
          EnvironmentId.make("env-a"),
          {
            entry: { target: { label: "Local" } },
            serverConfig: { providers: [failedProvider] },
          },
        ],
      ]);
      const activePool = collectLimitAccounts(envMap, NOW_MS);
      expect(activePool).toHaveLength(1);
      expect(activePool[0]?.limits.windows).toEqual([expectedWindow]);
      expect(collectLimitNotices(envMap, undefined, NOW_MS)).toEqual([
        "Devin: Devin could not read plan quota.",
      ]);
      const activeReport = collectProviderUsageLimits(INSTANCE_ID, [failedProvider], [], NOW_MS);
      expect(activeReport?.accounts).toHaveLength(1);
      expect(activeReport?.accounts[0]?.limits).toEqual(limitedFailed);

      const expiredFailed = composeDevinUsageLimits({
        plan: probeFailedPlan,
        failures: [scope.failure],
        checkedAt: NOW_ISO,
        nowMs: resetMs,
      });
      expect(expiredFailed, `${scope.label} probeFailed expired`).toEqual(probeFailedPlan);
      expect(collectLimitAccounts(envMap, resetMs)).toHaveLength(0);
      expect(collectLimitNotices(envMap, undefined, resetMs)).toEqual([
        "Devin: Devin could not read plan quota.",
      ]);
      const expiredReport = collectProviderUsageLimits(INSTANCE_ID, [failedProvider], [], resetMs);
      expect(expiredReport?.accounts).toHaveLength(1);
      expect(expiredReport?.accounts[0]?.limits).toEqual(probeFailedPlan);

      const limitedUnsupported = composeDevinUsageLimits({
        plan: unsupportedPlan,
        failures: [scope.failure],
        checkedAt: NOW_ISO,
        nowMs: NOW_MS,
      });
      expect(limitedUnsupported, `${scope.label} unsupported active`).toEqual({
        checkedAt: PLAN_CHECKED_AT,
        credentialFingerprint: "fp-account-a",
        windows: [expectedWindow],
      });
      const unsupportedProvider = devinProvider(limitedUnsupported);
      expect(exhaustedUsageWindow(unsupportedProvider, NOW_MS, "swe-2-high")).toBeDefined();
      expect(exhaustedUsageWindow(unsupportedProvider, NOW_MS, "other-model") !== undefined).toBe(
        scope.blocksOtherModel,
      );
      expect(exhaustedUsageWindow(unsupportedProvider, resetMs, "swe-2-high")).toBeUndefined();

      const expiredUnsupported = composeDevinUsageLimits({
        plan: unsupportedPlan,
        failures: [scope.failure],
        checkedAt: NOW_ISO,
        nowMs: resetMs,
      });
      expect(expiredUnsupported, `${scope.label} unsupported expired`).toEqual(unsupportedPlan);
    }
  });
});
