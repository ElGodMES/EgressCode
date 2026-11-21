import { msg } from "gt-react";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { subagentNotificationEvent } from "./V2LifecycleRow.logic";

const failedAt = "2026-10-09T12:21:00.000Z";
const beforeFailure = DateTime.makeUnsafe("2026-10-09T12:05:00.000Z");
const afterFailure = DateTime.makeUnsafe("2026-10-09T12:48:00.000Z");

describe("subagentNotificationEvent", () => {
  const notification = {
    outcome: "failed",
    createdAt: failedAt,
    historicalDetail: "Original failure",
  } as const;

  it.each([
    { outcome: "failed", status: "failed", label: "Failed" },
    { outcome: "completed", status: "completed", label: "Finished" },
    { outcome: "cancelled", status: "cancelled", label: "Stopped" },
  ] as const)(
    "preserves the $label outcome and its original detail after resumption",
    ({ outcome, status, label }) => {
      const current = subagentNotificationEvent(
        { status: "running", startedAt: afterFailure },
        { ...notification, outcome },
      );
      expect(current).toMatchObject({
        status,
        label: msg(label, { $context: "subagent task outcome" }),
        createdAt: failedAt,
        detail: "Original failure",
      });
    },
  );

  it("keeps historical detail even when the notification was delivered after the resume", () => {
    expect(
      subagentNotificationEvent(
        { status: "running", startedAt: afterFailure },
        { ...notification, createdAt: "2026-10-09T12:50:00.000Z" },
      ).detail,
    ).toBe("Original failure");
  });

  it("only substitutes historical detail after the run reported on has settled", () => {
    expect(
      subagentNotificationEvent({ status: "completed", startedAt: afterFailure }, notification)
        .detail,
    ).toBe("Original failure");
    expect(
      subagentNotificationEvent({ status: "failed", startedAt: beforeFailure }, notification)
        .detail,
    ).toBeUndefined();
  });
});
