import { useGT } from "gt-react";
import { cn } from "~/lib/utils";
import { Badge } from "../ui/badge";
import type { AgentTeamSendBlockReason } from "./chatViewSend";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";
import type { TeamRosterTooltipEntry } from "./sendToTeamComposer.logic";

const MAX_VISIBLE_ROSTER_ROWS = 12;

export function TeamRosterHoverCard(props: {
  teamLabel?: string | undefined;
  entries: ReadonlyArray<TeamRosterTooltipEntry>;
  blockReason?: AgentTeamSendBlockReason | null | undefined;
}) {
  const gt = useGT();
  const visibleEntries = props.entries.slice(0, MAX_VISIBLE_ROSTER_ROWS);
  const hiddenCount = Math.max(0, props.entries.length - MAX_VISIBLE_ROSTER_ROWS);
  const showNotice = props.blockReason != null || props.entries.length === 0;
  const isUnavailableNotice =
    props.blockReason === "orchestrator-unavailable" ||
    props.blockReason === "teammates-unavailable";
  const noticeText =
    props.blockReason === "orchestrator-unavailable"
      ? gt("Orchestrator unavailable")
      : props.blockReason === "teammates-unavailable"
        ? gt("No teammates available")
        : gt("Assign an orchestrator and a teammate in Settings");

  return (
    <div className="w-full min-w-60 max-w-88 text-left">
      <div className="mb-1 flex items-center justify-between gap-3 border-b border-border/60 pb-1">
        <span className="min-w-0 truncate text-xs font-medium text-foreground">
          {props.teamLabel || gt("Team")}
        </span>
        <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">
          {gt("{count, plural, one {{count} role} other {{count} roles}}", {
            count: props.entries.length,
          })}
        </span>
      </div>
      {showNotice ? (
        <div
          className={cn(
            visibleEntries.length > 0 && "mb-1",
            "text-2xs",
            isUnavailableNotice ? "text-destructive" : "text-muted-foreground",
          )}
        >
          {noticeText}
        </div>
      ) : null}
      {visibleEntries.length > 0 ? (
        <div className="grid grid-cols-1 gap-1">
          {visibleEntries.map((entry) => {
            const modelEffortTitle = entry.effortLabel
              ? `${entry.fullModelLabel} \u00b7 ${entry.effortLabel}`
              : entry.fullModelLabel;
            return (
              <div
                key={entry.roleId}
                className="flex min-w-0 items-center justify-between gap-3 text-xs leading-snug"
              >
                <div className="flex min-w-0 max-w-[48%] items-center gap-1">
                  <span
                    className={cn(
                      "truncate",
                      entry.isLead ? "font-medium text-foreground" : "text-muted-foreground",
                    )}
                  >
                    {entry.roleLabel}
                  </span>
                  {entry.isLead && entry.roleLabel.toLowerCase() !== "lead" ? (
                    <Badge variant="secondary" size="sm">
                      {gt("Lead", { $context: "team lead role badge" })}
                    </Badge>
                  ) : null}
                </div>
                <div className="flex min-w-0 items-center gap-1.5 whitespace-nowrap">
                  {entry.providerEntry ? (
                    <ProviderInstanceIcon
                      driverKind={entry.providerEntry.driverKind}
                      displayName={entry.providerEntry.displayName}
                      accentColor={entry.providerEntry.accentColor}
                      acpRegistryAgentId={entry.providerEntry.acpRegistryAgentId}
                      acpRegistryIconUrl={entry.providerEntry.acpRegistryIconUrl}
                      className="size-3.5 shrink-0"
                      iconClassName="size-3.5"
                    />
                  ) : null}
                  <span
                    data-slot="team-roster-model-effort"
                    aria-label={modelEffortTitle}
                    className="flex min-w-0 items-baseline whitespace-nowrap"
                  >
                    <span
                      className={cn(
                        "min-w-0 truncate",
                        entry.isUnavailable ? "text-destructive" : "text-foreground",
                      )}
                    >
                      {entry.fullModelLabel}
                    </span>
                    {entry.effortLabel ? (
                      <span
                        data-slot="team-roster-effort"
                        className="shrink-0 whitespace-pre text-muted-foreground"
                      >
                        {` \u00b7 ${entry.effortLabel}`}
                      </span>
                    ) : null}
                  </span>
                  {entry.isUnavailable ? (
                    <span className="shrink-0 text-3xs text-destructive">{gt("Unavailable")}</span>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      ) : null}
      {hiddenCount > 0 ? (
        <div className="mt-1 text-2xs text-muted-foreground">
          {gt("+{count} more", { count: hiddenCount })}
        </div>
      ) : null}
    </div>
  );
}
