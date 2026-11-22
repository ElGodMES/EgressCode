import { ProviderDriverKind, ProviderInstanceId, RunId } from "@egresscode/contracts";
import type { TurnActor } from "@egresscode/client-runtime/state/thread-execution";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { TurnActorBadge } from "./TurnActorBadge";

const baseActor: TurnActor = {
  runId: RunId.make("run-1"),
  providerInstanceId: ProviderInstanceId.make("claudeAgent"),
  driverKind: ProviderDriverKind.make("claudeAgent"),
  providerDisplayName: "Claude",
  accentColor: undefined,
  acpRegistryAgentId: undefined,
  acpRegistryIconUrl: undefined,
  showInstanceBadge: false,
  modelSlug: "claude-opus-4-7",
  roleLabel: "Orchestrator",
  modelLabel: "Claude Opus 4.7",
  fullModelLabel: "Claude Opus 4.7",
  effortLabel: "High",
};

describe("TurnActorBadge", () => {
  it("uses container-query width cap and keeps roleLabel unshrunk when modelLabel is present", () => {
    const html = renderToStaticMarkup(
      <TurnActorBadge actor={baseActor} showIcon={false} includeTooltip={false} />,
    );
    expect(html).toContain("shrink-0");
    expect(html).toContain("max-w-[min(22rem,48cqw)]");
    expect(html).toContain("max-w-[min(9rem,55%)] shrink-0 truncate");
    expect(html).toContain("min-w-0 shrink truncate");
  });

  it("lets roleLabel shrink with min-w-0 when modelLabel is absent", () => {
    const html = renderToStaticMarkup(
      <TurnActorBadge
        actor={{ ...baseActor, modelLabel: null }}
        showIcon={false}
        includeTooltip={false}
      />,
    );
    expect(html).toContain('class="min-w-0 truncate font-medium text-foreground/85">Orchestrator<');
    expect(html).not.toContain("max-w-[min(9rem,55%)]");
  });
});
