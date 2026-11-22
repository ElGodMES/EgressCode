import {
  formatTurnActorTooltip,
  type TurnActor,
} from "@egresscode/client-runtime/state/thread-execution";

import { cn } from "~/lib/utils";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";

export function turnActorHasText(
  actor: TurnActor | undefined,
  options?: { readonly includeEffort?: boolean },
): boolean {
  if (!actor) return false;
  const includeEffort = options?.includeEffort ?? true;
  return Boolean(actor.roleLabel || actor.modelLabel || (includeEffort && actor.effortLabel));
}

export function TurnActorIcon(props: { readonly actor: TurnActor; readonly className?: string }) {
  const { actor } = props;
  if (actor.driverKind === null) return null;
  return (
    <ProviderInstanceIcon
      driverKind={actor.driverKind}
      displayName={actor.providerDisplayName ?? actor.driverKind}
      accentColor={actor.accentColor}
      acpRegistryAgentId={actor.acpRegistryAgentId}
      acpRegistryIconUrl={actor.acpRegistryIconUrl}
      showBadge={actor.showInstanceBadge}
      size="compact"
      indicatorBackground="var(--background)"
      className={cn("shrink-0", props.className)}
    />
  );
}

export function TurnActorBadge(props: {
  readonly actor: TurnActor;
  readonly showIcon?: boolean;
  readonly showEffort?: boolean;
  readonly tone?: "active" | "completed";
  readonly includeTooltip?: boolean;
  readonly className?: string;
}) {
  const {
    actor,
    showIcon = true,
    showEffort = true,
    tone = "active",
    includeTooltip = true,
    className,
  } = props;
  const hasIcon = showIcon && actor.driverKind !== null;
  const roleLabel = actor.roleLabel;
  const modelLabel = actor.modelLabel;
  const effortLabel = showEffort ? actor.effortLabel : null;
  if (!hasIcon && !roleLabel && !modelLabel && !effortLabel) return null;

  const isCompleted = tone === "completed";
  const roleLayoutClassName = modelLabel ? "max-w-[min(9rem,55%)] shrink-0" : "min-w-0";
  const roleClassName = cn(
    roleLayoutClassName,
    "truncate font-medium text-foreground/85",
    isCompleted &&
      "transition-colors group-hover/fold-btn:text-foreground group-focus-visible/fold-btn:text-foreground",
  );
  const modelClassName = isCompleted
    ? "min-w-0 shrink truncate font-medium text-foreground/85 transition-colors group-hover/fold-btn:text-foreground group-focus-visible/fold-btn:text-foreground"
    : "min-w-0 shrink truncate font-medium text-foreground/85";
  const effortClassName = isCompleted
    ? "shrink-0 font-normal text-muted-foreground transition-colors group-hover/fold-btn:text-foreground/80 group-focus-visible/fold-btn:text-foreground/80 @max-[340px]:hidden"
    : "shrink-0 font-normal text-muted-foreground @max-[340px]:hidden";
  const tooltip = includeTooltip ? formatTurnActorTooltip(actor) : undefined;

  const badge = (
    <span
      data-turn-actor="true"
      className={cn(
        "inline-flex min-w-0 shrink-0 max-w-[min(22rem,48cqw)] items-center gap-1.5",
        className,
      )}
    >
      {hasIcon && <TurnActorIcon actor={actor} />}
      {roleLabel && <span className={roleClassName}>{roleLabel}</span>}
      {roleLabel && (modelLabel || effortLabel) && (
        <span aria-hidden="true" className="shrink-0 text-muted-foreground/60">
          ·
        </span>
      )}
      {modelLabel && <span className={modelClassName}>{modelLabel}</span>}
      {effortLabel && <span className={effortClassName}>{effortLabel}</span>}
    </span>
  );

  if (!tooltip) return badge;
  return (
    <Tooltip>
      <TooltipTrigger render={badge} />
      <TooltipPopup side="top">{tooltip}</TooltipPopup>
    </Tooltip>
  );
}
