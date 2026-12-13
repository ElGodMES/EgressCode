import { msg, useMessages } from "gt-react";
import { m } from "~/i18n/messages";
import type {
  EnvironmentId,
  ProviderInstanceId,
  ServerProvider,
  UsageLimitSourceSnapshots,
} from "@egresscode/contracts";
import {
  collectProviderUsageLimits,
  hasProviderUsageLimits,
  nextProviderUsageLimitsDeadlineMs,
} from "@egresscode/shared/usageLimits";
import { useState } from "react";
import { useStableCallback } from "../../hooks/useStableCallback";
import { toastManager } from "../ui/toast";
import { useDevinDeadlineNow } from "../usage/UsageLimits";
import { usageLimitsBannerItem } from "./ComposerUsageLimits";

/** Keep opened data live. Retain hidden panels during reconnect; clear when quota-spending work resumes. */
export function useUsageLimitsPanel(input: {
  readonly environmentId: EnvironmentId;
  readonly threadKey: string;
  readonly panelKey: string | null;
  readonly providerInstanceId: ProviderInstanceId | null;
  readonly providers: readonly ServerProvider[];
  readonly sources: UsageLimitSourceSnapshots;
}) {
  const { environmentId, threadKey, panelKey, providerInstanceId, providers, sources } = input;
  const messages = useMessages();
  const [panel, setPanel] = useState<{
    readonly key: string;
    readonly threadKey: string;
    readonly now: number;
  } | null>(null);
  if (panel !== null && panelKey !== null && panel.key !== panelKey) {
    setPanel(null);
  }
  const activePanel =
    panel !== null && panelKey !== null && panel.key === panelKey && providerInstanceId !== null
      ? panel
      : null;
  const evaluationNow = useDevinDeadlineNow(
    (currentNow) =>
      activePanel !== null && providerInstanceId !== null
        ? nextProviderUsageLimitsDeadlineMs(providerInstanceId, providers, sources, currentNow)
        : null,
    activePanel?.now ?? 0,
  );
  const report =
    activePanel !== null && providerInstanceId !== null
      ? collectProviderUsageLimits(
          providerInstanceId,
          providers,
          sources,
          activePanel.now,
          evaluationNow,
        )
      : null;
  const banner =
    report !== null && activePanel !== null
      ? // A fresh id per opening: the stack keeps the last dismissed id as "exiting".
        usageLimitsBannerItem(
          `usage-limits:${activePanel.key}:${activePanel.now}`,
          report,
          environmentId,
          () => setPanel(null),
          messages,
          sources,
        )
      : null;
  // Intercept /usage-limits only when Limits has selected-provider data.
  const offered =
    providerInstanceId !== null && hasProviderUsageLimits(providerInstanceId, providers, sources);

  const open = useStableCallback(() => {
    const now = Date.now();
    const nextReport =
      providerInstanceId !== null && panelKey !== null
        ? collectProviderUsageLimits(providerInstanceId, providers, sources, now)
        : null;
    if (nextReport && panelKey !== null) {
      setPanel({ key: panelKey, threadKey, now });
      return true;
    }
    setPanel(null);
    toastManager.add({
      type: "info",
      title: m(msg("Usage limits are unavailable for this provider")),
    });
    return false;
  });
  // Async responses may clear only their originating thread's panel.
  const clearFor = useStableCallback((originThreadKey: string) =>
    setPanel((current) =>
      current !== null && current.threadKey === originThreadKey ? null : current,
    ),
  );

  return { banner, offered, open, clearFor };
}
