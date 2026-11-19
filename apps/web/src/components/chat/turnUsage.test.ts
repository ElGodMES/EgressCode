import { RunAttemptId, RunId } from "@egresscode/contracts";
import { describe, expect, it } from "vite-plus/test";

import { formatTurnUsageByRunId, summarizeTurnUsage } from "./turnUsage.ts";
import type { OrchestrationV2ProviderTurn } from "@egresscode/contracts";

const turn = (
  attemptId: string | null,
  usage: OrchestrationV2ProviderTurn["turnTokenUsage"],
): OrchestrationV2ProviderTurn =>
  ({
    runAttemptId: attemptId === null ? null : RunAttemptId.make(attemptId),
    turnTokenUsage: usage,
  }) as OrchestrationV2ProviderTurn;

describe("summarizeTurnUsage", () => {
  it("sums complete turns and a reported price", () => {
    expect(
      summarizeTurnUsage([
        turn("a", {
          usageScope: "main_agent",
          usageStatus: "complete",
          inputTokens: 1000,
          outputTokens: 200,
          hasSubagents: false,
          cost: { amount: 0.01, currency: "USD" },
        }),
        turn("a", {
          usageScope: "main_agent",
          usageStatus: "partial",
          hasSubagents: false,
        }),
      ]),
    ).toEqual({
      inputTokens: 1000,
      outputTokens: 200,
      costAmount: 0.01,
      costCurrency: "USD",
    });
  });
});

describe("formatTurnUsageByRunId", () => {
  it("joins a turn onto its run through the attempt", () => {
    const labels = formatTurnUsageByRunId(
      [{ id: RunAttemptId.make("attempt-1"), runId: RunId.make("run-1") }],
      [
        turn("attempt-1", {
          usageScope: "main_agent",
          usageStatus: "complete",
          inputTokens: 1500,
          outputTokens: 400,
          hasSubagents: false,
        }),
      ],
    );
    expect(labels.get(RunId.make("run-1"))).toBe("1.5k in / 400 out");
  });
});
