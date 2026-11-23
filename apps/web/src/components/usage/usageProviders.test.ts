import { describe, expect, it } from "vite-plus/test";

import {
  PROVIDER_ORDER,
  PROVIDER_PRESENTATION,
  providersWithUsage,
  rankProvidersByMetric,
} from "./usageProviders";

describe("providersWithUsage", () => {
  it("keeps unpriced Devin sessions with tokens and $0.00 cost visible across Tokens and Cost views", () => {
    const totals = [
      { provider: "codex" as const, totalTokens: 0, costUsd: 0 },
      { provider: "claude" as const, totalTokens: 500, costUsd: 1.25 },
      { provider: "devin" as const, totalTokens: 2_400, costUsd: 0 },
    ];

    expect(providersWithUsage(totals)).toEqual(["claude", "devin"]);
    expect(rankProvidersByMetric(["claude", "devin"], totals, "tokens")).toEqual([
      "devin",
      "claude",
    ]);
    expect(rankProvidersByMetric(["claude", "devin"], totals, "cost")).toEqual(["claude", "devin"]);
    expect(PROVIDER_ORDER).toContain("devin");
    expect(PROVIDER_PRESENTATION.devin).toMatchObject({
      label: "Devin",
      driverKind: "acpRegistry",
      acpRegistryAgentId: "devin",
    });
  });
});

describe("rankProvidersByMetric", () => {
  it("ranks by the selected metric, highest first", () => {
    const totals = [
      { provider: "codex" as const, totalTokens: 100, costUsd: 20 },
      { provider: "claude" as const, totalTokens: 200, costUsd: 10 },
    ];
    const providers = ["codex", "claude"] as const;

    expect(rankProvidersByMetric(providers, totals, "tokens")).toEqual(["claude", "codex"]);
    expect(rankProvidersByMetric(providers, totals, "cost")).toEqual(["codex", "claude"]);
  });

  it("keeps ties in input order without reordering the shared provider list", () => {
    const totals = [
      { provider: "codex" as const, totalTokens: 10, costUsd: 1 },
      { provider: "claude" as const, totalTokens: 10, costUsd: 1 },
      { provider: "grok" as const, totalTokens: 20, costUsd: 2 },
    ];
    const providers = ["claude", "codex", "grok"] as const;

    expect(rankProvidersByMetric(providers, totals, "tokens")).toEqual(["grok", "claude", "codex"]);
    expect(providers).toEqual(["claude", "codex", "grok"]);
  });
});
