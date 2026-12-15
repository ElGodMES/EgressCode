import { describe, expect, it } from "vite-plus/test";

import { applyUsageLimitsUpdate, resolveUsageLimitsAfterProbe } from "./usageLimits.ts";

const checkedAt = "2026-09-03T12:00:00.000Z";
const session = {
  id: "five_hour",
  kind: "session",
  label: "Session",
  usedPercent: 40,
  windowDurationMins: 300,
  resetsAt: "2026-09-03T14:00:00.000Z",
} as const;
const weekly = {
  id: "seven_day",
  kind: "weekly",
  label: "Weekly",
  usedPercent: 20,
  windowDurationMins: 10_080,
} as const;
const published = { checkedAt, windows: [session, weekly] };

describe("applyUsageLimitsUpdate", () => {
  it("returns the published object itself when no window moved", () => {
    const next = applyUsageLimitsUpdate({
      previous: published,
      checkedAt: "2026-09-03T12:00:05.000Z",
      update: {
        windows: [
          { ...weekly },
          { id: "five_hour", kind: "session", label: "Session", usedPercent: 40 },
        ],
      },
    });
    expect(next).toBe(published);
    const scoped = { checkedAt, windows: [{ ...weekly, modelIds: ["opencode/a"] }] };
    const providerScoped = { checkedAt, windows: [{ ...weekly, providerIds: ["opencode"] }] };
    expect(
      applyUsageLimitsUpdate({
        previous: providerScoped,
        checkedAt,
        update: { windows: [{ ...weekly, providerIds: ["console-custom"] }] },
      })?.windows[0]?.providerIds,
    ).toEqual(["console-custom"]);
    expect(
      applyUsageLimitsUpdate({
        previous: scoped,
        checkedAt,
        update: { windows: [{ ...weekly, modelIds: ["opencode/a"] }] },
      }),
    ).toBe(scoped);
    expect(
      applyUsageLimitsUpdate({
        previous: scoped,
        checkedAt,
        update: { windows: [{ ...weekly, modelIds: ["opencode/b"] }] },
      })?.windows[0]?.modelIds,
    ).toEqual(["opencode/b"]);
  });

  it("upserts by id and keeps the reset a percent-only update omits", () => {
    const next = applyUsageLimitsUpdate({
      previous: published,
      checkedAt: "2026-09-03T12:00:05.000Z",
      update: {
        windows: [{ id: "five_hour", kind: "session", label: "Session", usedPercent: 55 }],
      },
    });
    expect(next).not.toBe(published);
    expect(next).toEqual({
      checkedAt: "2026-09-03T12:00:05.000Z",
      windows: [{ ...session, usedPercent: 55 }, weekly],
    });
  });

  it("leaves an unsupported account and an empty update alone", () => {
    const unsupported = { checkedAt, windows: [], unavailable: { reason: "unsupported" as const } };
    expect(
      applyUsageLimitsUpdate({ previous: unsupported, checkedAt, update: { windows: [session] } }),
    ).toBe(unsupported);
    expect(
      applyUsageLimitsUpdate({ previous: published, checkedAt, update: { windows: [] } }),
    ).toBe(published);
  });

  it("marks a first sparse update as unavailable", () => {
    expect(
      applyUsageLimitsUpdate({ previous: undefined, checkedAt, update: { windows: [weekly] } }),
    ).toEqual({ checkedAt, windows: [weekly], unavailable: { reason: "probeFailed" } });
  });

  it("preserves reset credits, localBudget, and a $0 cap when a streamed window update changes usage", () => {
    const resetCredits = { availableCount: 2, nextExpiresAt: "2026-10-01T00:00:00.000Z" };
    const localBudget = {
      scope: "application" as const,
      periodStartAt: "2026-09-01T00:00:00.000Z",
      periodEndAt: "2026-10-01T00:00:00.000Z",
      anchorDay: 1,
      monthlySpendLimitMicroUsd: 50_000,
      settledSpendMicroUsd: 12_500,
      activeReservedMicroUsd: 3_000,
      unresolvedHoldMicroUsd: 0,
      totalCommittedMicroUsd: 15_500,
      remainingMicroUsd: 34_500,
      activeConcurrentRequests: 1,
      maxConcurrentRequests: 2,
      maxOutputTokens: 4096,
      unresolvedRequestCount: 0,
      blockedByZeroCap: false,
      isLocalEstimateOnly: true as const,
    };
    const next = applyUsageLimitsUpdate({
      previous: { ...published, resetCredits, zeroSpendCap: true, localBudget },
      checkedAt: "2026-09-03T12:00:05.000Z",
      update: { windows: [{ ...session, usedPercent: 55 }] },
    });

    expect(next).toEqual({
      checkedAt: "2026-09-03T12:00:05.000Z",
      windows: [{ ...session, usedPercent: 55 }, weekly],
      resetCredits,
      zeroSpendCap: true,
      localBudget,
    });
  });
});

describe("resolveUsageLimitsAfterProbe", () => {
  it("uses read order for windows while taking metadata from the successful probe", () => {
    const live = {
      checkedAt: "2026-09-03T12:00:05.000Z",
      windows: [
        { ...session, usedPercent: 95 },
        { ...weekly, usedPercent: 70 },
      ],
      resetCredits: { availableCount: 2 },
      externalUsage: { label: "Old dashboard", url: "https://example.com/old" },
    };
    const probed = {
      ...published,
      windows: [{ ...session, usedPercent: 0 }],
      resetCredits: { availableCount: 1 },
      externalUsage: { label: "Usage dashboard", url: "https://example.com/usage" },
    };

    expect(resolveUsageLimitsAfterProbe({ published: live, probed })).toEqual({
      ...probed,
      checkedAt: live.checkedAt,
      windows: live.windows,
    });

    const sameTime = { ...probed, checkedAt: live.checkedAt };
    const newer = { ...probed, checkedAt: "2026-09-03T12:00:06.000Z" };
    expect(resolveUsageLimitsAfterProbe({ published: live, probed: sameTime })).toEqual(sameTime);
    expect(resolveUsageLimitsAfterProbe({ published: live, probed: newer })).toEqual(newer);
  });

  it("preserves newer published localBudget and zeroSpendCap transitions over an older probe", () => {
    const baseBudget = {
      scope: "application" as const,
      periodStartAt: "2026-09-01T00:00:00.000Z",
      periodEndAt: "2026-10-01T00:00:00.000Z",
      anchorDay: 1,
      settledSpendMicroUsd: 0,
      activeReservedMicroUsd: 0,
      unresolvedHoldMicroUsd: 0,
      totalCommittedMicroUsd: 0,
      activeConcurrentRequests: 0,
      maxConcurrentRequests: 2,
      maxOutputTokens: 4096,
      unresolvedRequestCount: 0,
      isLocalEstimateOnly: true as const,
    };
    const zeroCapLimits = {
      checkedAt: "2026-09-03T12:00:00.000Z",
      windows: [],
      zeroSpendCap: true,
      localBudget: {
        ...baseBudget,
        monthlySpendLimitMicroUsd: 0,
        remainingMicroUsd: 0,
        blockedByZeroCap: true,
      },
    };
    const fundedLimits = {
      checkedAt: "2026-09-03T12:00:05.000Z",
      windows: [
        {
          id: "openai-local-monthly-spend",
          kind: "monthly" as const,
          label: "Local monthly cap",
          usedPercent: 25,
          resetsAt: "2026-10-01T00:00:00.000Z",
        },
      ],
      localBudget: {
        ...baseBudget,
        monthlySpendLimitMicroUsd: 50_000,
        settledSpendMicroUsd: 12_500,
        totalCommittedMicroUsd: 12_500,
        remainingMicroUsd: 37_500,
        blockedByZeroCap: false,
      },
    };

    // Newer funded live update beats older $0-cap probe and drops stale zeroSpendCap.
    expect(
      resolveUsageLimitsAfterProbe({ published: fundedLimits, probed: zeroCapLimits }),
    ).toEqual(fundedLimits);

    // Newer $0-cap live update beats older funded probe and restores zeroSpendCap.
    const newerZeroCap = { ...zeroCapLimits, checkedAt: "2026-09-03T12:00:10.000Z" };
    expect(resolveUsageLimitsAfterProbe({ published: newerZeroCap, probed: fundedLimits })).toEqual(
      newerZeroCap,
    );
  });

  it("keeps the last good windows through a failed probe but not an unsupported one", () => {
    const failed = { checkedAt, windows: [], unavailable: { reason: "probeFailed" as const } };
    const unsupported = { checkedAt, windows: [], unavailable: { reason: "unsupported" as const } };
    expect(resolveUsageLimitsAfterProbe({ published, probed: failed })).toBe(published);
    expect(resolveUsageLimitsAfterProbe({ published, probed: unsupported })).toBe(unsupported);
    expect(resolveUsageLimitsAfterProbe({ published: undefined, probed: failed })).toBe(failed);
  });
});
