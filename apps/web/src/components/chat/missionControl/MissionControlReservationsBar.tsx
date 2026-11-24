import { useAtomValue } from "@effect/atom-react";
import {
  formatReservationConflictMode,
  summarizeReservationConflicts,
} from "@egresscode/client-runtime/mission-control";
import type {
  EnvironmentId,
  OrchestrationV2FileReservation,
  OrchestrationV2FileReservationMode,
  ReservationConflictMode,
  ThreadId,
} from "@egresscode/contracts";
import { Atom } from "effect/reactivity";
import { useGT } from "gt-react";
import { AlertTriangleIcon, FileCodeIcon, LockIcon, UnlockIcon } from "lucide-react";
import { useState } from "react";

import { orchestrationEnvironment } from "~/state/orchestration";
import { useAtomCommand } from "~/state/use-atom-command";
import { Alert, AlertDescription, AlertTitle } from "../../ui/alert";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { MiddleTruncate } from "../../ui/middle-truncate";
import { toastManager } from "../../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../ui/tooltip";

export interface MissionControlReservationsBarProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly reservations: ReadonlyArray<OrchestrationV2FileReservation>;
  readonly conflictMode?:
    | ReservationConflictMode
    | OrchestrationV2FileReservationMode
    | null
    | undefined;
  readonly onOpenFile?: (filePath: string) => void;
}

const RELEASE_DISABLED_ATOM = Atom.make(false);

export function MissionControlReservationsBar({
  environmentId,
  threadId,
  reservations,
  conflictMode,
  onOpenFile,
}: MissionControlReservationsBarProps) {
  const gt = useGT();
  const [releasingId, setReleasingId] = useState<string | null>(null);
  const [releaseError, setReleaseError] = useState<string | null>(null);

  // Guard optional permissionAtom so partial test mocks of orchestrationEnvironment never throw.
  const releasePermissionAtom =
    typeof orchestrationEnvironment.releaseReservation?.permissionAtom === "function"
      ? orchestrationEnvironment.releaseReservation.permissionAtom(environmentId)
      : RELEASE_DISABLED_ATOM;
  const canRelease = useAtomValue(releasePermissionAtom);
  const releaseReservation = useAtomCommand(orchestrationEnvironment.releaseReservation, {
    reportFailure: false,
  });

  const activeReservations = reservations.filter((reservation) => reservation.releasedAt === null);
  if (activeReservations.length === 0) return null;

  const conflicts = summarizeReservationConflicts(activeReservations);
  const conflictPaths = new Set<string>();
  const conflictingIds = new Set<string>();
  for (const conflict of conflicts) {
    conflictingIds.add(conflict.reservation.id);
    for (const path of conflict.overlappingPaths) {
      conflictPaths.add(path);
    }
  }
  const uniqueConflictPaths = [...conflictPaths];
  const hasEnforcedConflict = conflicts.some((conflict) => conflict.isEnforced);
  const headerConflictModeDisplay =
    conflictMode != null ? formatReservationConflictMode(conflictMode) : null;

  const handleRelease = async (reservation: OrchestrationV2FileReservation) => {
    if (!canRelease || releasingId !== null) return;
    setReleaseError(null);
    setReleasingId(reservation.id);
    const result = await releaseReservation({
      environmentId,
      input: { threadId, reservationId: reservation.id },
    });
    setReleasingId(null);
    if (result._tag === "Failure") {
      const message = gt("Could not release file reservation.");
      setReleaseError(message);
      toastManager.add({
        type: "error",
        title: message,
      });
    }
  };

  return (
    <div data-slot="mission-control-reservations" className="min-w-0 max-w-full space-y-1.5">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-1 text-xs font-medium text-foreground/90">
        <span className="flex min-w-0 items-center gap-1">
          <LockIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="truncate">{gt("File reservations")}</span>
        </span>
        <div className="flex shrink-0 items-center gap-1">
          {headerConflictModeDisplay !== null ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Badge
                    size="sm"
                    variant={headerConflictModeDisplay.blocksWrites ? "error" : "warning"}
                    data-slot="reservation-policy-mode"
                    data-conflict-mode={headerConflictModeDisplay.mode}
                  />
                }
              >
                {headerConflictModeDisplay.blocksWrites ? gt("Enforce") : gt("Advisory")}
              </TooltipTrigger>
              <TooltipPopup side="top">{headerConflictModeDisplay.description}</TooltipPopup>
            </Tooltip>
          ) : null}
          <span className="shrink-0 tabular-nums text-2xs text-muted-foreground">
            {activeReservations.length}
          </span>
        </div>
      </div>

      {uniqueConflictPaths.length > 0 ? (
        <Alert variant={hasEnforcedConflict ? "error" : "warning"}>
          <AlertTriangleIcon aria-hidden="true" />
          <AlertTitle>
            {gt("Overlapping file scope ({count})", {
              count: String(uniqueConflictPaths.length),
            })}
          </AlertTitle>
          <AlertDescription>
            <div className="flex min-w-0 flex-wrap gap-1">
              {uniqueConflictPaths.map((filePath) => (
                <button
                  key={filePath}
                  type="button"
                  disabled={!onOpenFile}
                  onClick={() => onOpenFile?.(filePath)}
                  className="inline-flex min-w-0 max-w-full cursor-pointer items-center gap-1 rounded bg-background/60 px-1 py-0.5 font-mono text-2xs text-foreground hover:bg-background disabled:cursor-default"
                >
                  <FileCodeIcon className="size-3 shrink-0" aria-hidden="true" />
                  <MiddleTruncate value={filePath} showTitle={false} className="min-w-0" />
                </button>
              ))}
            </div>
          </AlertDescription>
        </Alert>
      ) : null}

      {releaseError ? (
        <p role="alert" className="text-2xs text-destructive break-words">
          {releaseError}
        </p>
      ) : null}

      <ul aria-label={gt("Active file reservations")} className="min-w-0 max-w-full space-y-1.5">
        {activeReservations.map((reservation) => {
          const isConflicting = conflictingIds.has(reservation.id);
          const ownerDisplay = reservation.ownerLabel ?? reservation.ownerThreadId;
          const isReleasing = releasingId === reservation.id;
          const modeDisplay = formatReservationConflictMode(reservation.mode);

          return (
            <li
              key={reservation.id}
              data-reservation-id={reservation.id}
              className="min-w-0 max-w-full space-y-1 rounded-md border border-border/60 bg-muted/20 p-1.5"
            >
              <div className="flex min-w-0 flex-wrap items-center justify-between gap-1">
                <div className="flex min-w-0 flex-wrap items-center gap-1">
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <Badge
                          size="sm"
                          variant={modeDisplay.blocksWrites ? "error" : "warning"}
                          data-slot="reservation-conflict-mode"
                          data-conflict-mode={modeDisplay.mode}
                        />
                      }
                    >
                      {modeDisplay.blocksWrites ? gt("Enforce") : gt("Advisory")}
                    </TooltipTrigger>
                    <TooltipPopup side="top">{modeDisplay.description}</TooltipPopup>
                  </Tooltip>
                  {isConflicting ? (
                    <Badge size="sm" variant="warning">
                      {gt("Overlap")}
                    </Badge>
                  ) : null}
                  <span className="min-w-0 max-w-full truncate text-2xs font-medium text-foreground">
                    {ownerDisplay}
                  </span>
                </div>

                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        variant="ghost-muted"
                        size="micro"
                        disabled={!canRelease || isReleasing}
                        aria-label={gt("Release reservation {owner}", { owner: ownerDisplay })}
                        onClick={() => void handleRelease(reservation)}
                      />
                    }
                  >
                    <UnlockIcon aria-hidden="true" />
                    <span>{gt("Release")}</span>
                  </TooltipTrigger>
                  <TooltipPopup side="top">
                    {canRelease
                      ? gt("Release this file-scope reservation")
                      : gt("Releasing reservations is not permitted on this connection.")}
                  </TooltipPopup>
                </Tooltip>
              </div>

              {reservation.files.length > 0 ? (
                <div className="flex min-w-0 max-w-full flex-wrap gap-1">
                  {reservation.files.map((filePath) => (
                    <Tooltip key={filePath}>
                      <TooltipTrigger
                        render={
                          <button
                            type="button"
                            disabled={!onOpenFile}
                            onClick={() => onOpenFile?.(filePath)}
                            className="inline-flex min-w-0 max-w-full cursor-pointer items-center gap-1 rounded border border-border/60 bg-background/70 px-1.5 py-0.5 font-mono text-2xs text-foreground hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-default disabled:hover:bg-background/70"
                          />
                        }
                      >
                        <FileCodeIcon
                          className="size-3 shrink-0 text-muted-foreground"
                          aria-hidden="true"
                        />
                        <MiddleTruncate value={filePath} showTitle={false} className="min-w-0" />
                      </TooltipTrigger>
                      <TooltipPopup side="top">{filePath}</TooltipPopup>
                    </Tooltip>
                  ))}
                </div>
              ) : null}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
