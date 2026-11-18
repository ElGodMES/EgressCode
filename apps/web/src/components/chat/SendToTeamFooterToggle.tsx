import { UsersIcon } from "lucide-react";
import { memo } from "react";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ComposerControl, ComposerControlIcon } from "./ComposerControl";
import { cn } from "~/lib/utils";

export const SendToTeamFooterToggle = memo(function SendToTeamFooterToggle(props: {
  readonly pressed: boolean;
  readonly onToggle: () => void;
  readonly disabled: boolean;
  readonly disabledTooltip: string | null;
  readonly enabledTooltip: string;
  readonly label: string;
  readonly shortLabel: string;
  readonly iconOnly: boolean;
  readonly size: "sm" | "xs";
}) {
  const control = (
    <ComposerControl
      type="button"
      size={props.size}
      aria-pressed={props.pressed}
      aria-label={props.label}
      disabled={props.disabled}
      onClick={props.onToggle}
      className={cn("shrink-0", props.iconOnly ? "px-1.75" : undefined)}
    >
      <ComposerControlIcon icon={UsersIcon} size={props.size} />
      {props.iconOnly ? (
        <span className="sr-only">{props.shortLabel}</span>
      ) : (
        <span data-composer-control-label>{props.shortLabel}</span>
      )}
    </ComposerControl>
  );
  const tooltip = props.disabled
    ? (props.disabledTooltip ?? props.label)
    : props.enabledTooltip;
  return (
    <Tooltip>
      <TooltipTrigger render={control} />
      <TooltipPopup side="top">{tooltip}</TooltipPopup>
    </Tooltip>
  );
});