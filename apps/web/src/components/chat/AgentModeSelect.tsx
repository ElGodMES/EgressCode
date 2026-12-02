import { useState } from "react";
import { ChevronDownIcon } from "lucide-react";
import { useGT } from "gt-react";
import type {
  AgentRole,
  AgentRoleAssignments,
  AgentTeam,
  AgentTeamSlot,
  ModelSelection,
  ProviderInstanceId,
} from "@egresscode/contracts";
import { resolveAgentTeamAssignments } from "@egresscode/shared/agentTeamSend";
import type { AppModelOption } from "../../modelSelection";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { Select, SelectItem, SelectPopup, SelectValue } from "../ui/select";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ComposerSelectControl, type ComposerControlSize } from "./ComposerControl";
import { useComposerMenuProps } from "./composerEventScope";
import {
  resolveSendToTeamBlockReason,
  resolveTeamRosterTooltipEntries,
} from "./sendToTeamComposer.logic";
import { TeamRosterHoverCard } from "./TeamRosterHoverCard";

function formatBlockReasonLabel(
  blockReason: NonNullable<ReturnType<typeof resolveSendToTeamBlockReason>>,
  gt: ReturnType<typeof useGT>,
) {
  if (blockReason === "orchestrator-unavailable") {
    return gt("Orchestrator unavailable");
  }
  if (blockReason === "teammates-unavailable") {
    return gt("No teammates available");
  }
  return gt("Assign an orchestrator and a teammate in Settings");
}

export function AgentModeSelect(props: {
  size: ComposerControlSize;
  multipleModelSelections: ReadonlyArray<ModelSelection> | null;
  selectedSlot: AgentTeamSlot | null | undefined;
  agentTeams: ReadonlyArray<AgentTeam>;
  agentRoles: ReadonlyArray<AgentRole>;
  primaryRoleAssignments: AgentRoleAssignments;
  providerInstanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  modelOptionsByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<AppModelOption>>;
  onSelectTeam: (slot: AgentTeamSlot | null) => void;
}) {
  const gt = useGT();
  const composerFloatingLayerProps = useComposerMenuProps();
  const [open, setOpen] = useState(false);
  const [activeOptionTipId, setActiveOptionTipId] = useState<string | null>(null);

  const currentValue =
    props.multipleModelSelections !== null
      ? "models"
      : props.selectedSlot === undefined
        ? "default"
        : (props.selectedSlot ?? "single");

  const teamOptions = props.agentTeams.map((team) => {
    const roster = resolveAgentTeamAssignments(
      team.id,
      props.agentRoles,
      props.primaryRoleAssignments,
      props.agentTeams,
    );
    const blockReason = resolveSendToTeamBlockReason({
      strictRoster: true,
      roleAssignments: roster,
      providerInstanceEntries: props.providerInstanceEntries,
    });
    const entries = resolveTeamRosterTooltipEntries({
      roleAssignments: roster,
      agentRoles: props.agentRoles,
      instanceEntries: props.providerInstanceEntries,
      modelOptionsByInstance: props.modelOptionsByInstance,
    });
    return { team, entries, blockReason };
  });

  const items: Record<string, string> = {
    single: gt("Single agent"),
  };
  if (props.multipleModelSelections !== null) {
    items.models = gt("Models");
  }
  if (props.selectedSlot === undefined) {
    items.default = gt("Execution mode");
  }
  if (
    props.selectedSlot != null &&
    props.agentTeams.every((team) => team.id !== props.selectedSlot)
  ) {
    items[props.selectedSlot] = props.selectedSlot;
  }
  for (const { team } of teamOptions) {
    items[team.id] = team.label;
  }

  const activeSelectedTeam =
    props.multipleModelSelections === null && props.selectedSlot != null
      ? teamOptions.find((option) => option.team.id === props.selectedSlot)
      : undefined;

  return (
    <Select
      modal={false}
      open={open}
      onOpenChange={(nextOpen) => {
        setOpen(nextOpen);
        if (!nextOpen) {
          setActiveOptionTipId(null);
        }
      }}
      value={currentValue}
      items={items}
      onValueChange={(value, eventDetails) => {
        if (eventDetails.reason === "none") return;
        if (value === "single") {
          props.onSelectTeam(null);
        } else if (props.agentTeams.some((team) => team.id === value)) {
          props.onSelectTeam(value);
        }
      }}
    >
      <Tooltip disabled={open || !activeSelectedTeam}>
        <TooltipTrigger
          render={
            <ComposerSelectControl
              size={props.size}
              aria-label={gt("Agent mode")}
              className="min-w-0 max-w-36 shrink justify-between"
            />
          }
        >
          <span data-composer-control-label className="min-w-0 flex-1 truncate text-left">
            <SelectValue />
          </span>
          <ChevronDownIcon
            aria-hidden="true"
            data-composer-control-chevron
            className="size-3.5 shrink-0 opacity-70"
          />
        </TooltipTrigger>
        {activeSelectedTeam ? (
          <TooltipPopup side="top" align="start" className="max-w-72">
            <TeamRosterHoverCard
              teamLabel={activeSelectedTeam.team.label}
              entries={activeSelectedTeam.entries}
              blockReason={activeSelectedTeam.blockReason}
            />
          </TooltipPopup>
        ) : null}
      </Tooltip>
      <SelectPopup
        side="top"
        align="start"
        alignItemWithTrigger={false}
        matchTriggerWidth={false}
        {...composerFloatingLayerProps}
        className="min-w-40 max-w-56"
        onPointerLeave={() => setActiveOptionTipId(null)}
      >
        {props.multipleModelSelections !== null ? (
          <div className="w-full" onPointerEnter={() => setActiveOptionTipId(null)}>
            <SelectItem value="models" disabled onFocus={() => setActiveOptionTipId(null)}>
              {gt("Models")}
            </SelectItem>
          </div>
        ) : null}
        {props.selectedSlot === undefined ? (
          <div className="w-full" onPointerEnter={() => setActiveOptionTipId(null)}>
            <SelectItem value="default" disabled onFocus={() => setActiveOptionTipId(null)}>
              {gt("Execution mode")}
            </SelectItem>
          </div>
        ) : null}
        <SelectItem
          value="single"
          onPointerEnter={() => setActiveOptionTipId(null)}
          onFocus={() => setActiveOptionTipId(null)}
        >
          {gt("Single agent")}
        </SelectItem>
        {props.selectedSlot != null &&
        props.agentTeams.every((team) => team.id !== props.selectedSlot) ? (
          <div className="w-full" onPointerEnter={() => setActiveOptionTipId(null)}>
            <SelectItem
              value={props.selectedSlot}
              disabled
              onFocus={() => setActiveOptionTipId(null)}
            >
              {props.selectedSlot}
            </SelectItem>
          </div>
        ) : null}
        {teamOptions.map(({ team, entries, blockReason }) => (
          <Tooltip key={team.id} open={open && activeOptionTipId === team.id} disableHoverablePopup>
            <TooltipTrigger
              render={
                <div
                  className="w-full"
                  data-team-option={team.id}
                  onPointerEnter={() => setActiveOptionTipId(team.id)}
                  onPointerLeave={() =>
                    setActiveOptionTipId((current) => (current === team.id ? null : current))
                  }
                  onFocus={() => setActiveOptionTipId(team.id)}
                  onBlur={() =>
                    setActiveOptionTipId((current) => (current === team.id ? null : current))
                  }
                />
              }
            >
              <SelectItem value={team.id} disabled={blockReason !== null}>
                <span className="block truncate">{team.label}</span>
                {blockReason !== null ? (
                  <span className="sr-only">{formatBlockReasonLabel(blockReason, gt)}</span>
                ) : null}
              </SelectItem>
            </TooltipTrigger>
            <TooltipPopup side="right" align="start" sideOffset={8} className="max-w-72">
              <TeamRosterHoverCard
                teamLabel={team.label}
                entries={entries}
                blockReason={blockReason}
              />
            </TooltipPopup>
          </Tooltip>
        ))}
      </SelectPopup>
    </Select>
  );
}
