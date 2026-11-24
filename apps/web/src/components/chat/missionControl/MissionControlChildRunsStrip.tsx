import { scopeThreadRef } from "@egresscode/client-runtime/environment";
import { formatSpecialistRoleLabel } from "@egresscode/client-runtime/mission-control";
import {
  AuthOrchestrationOperateScope,
  SPECIALIST_AGENT_ROLE_IDS,
  type EnvironmentId,
  type NodeId,
  type OrchestrationV2Subagent,
  type SpecialistAgentRoleId,
  type ThreadId,
} from "@egresscode/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import {
  BanIcon,
  CheckCircle2Icon,
  ChevronDownIcon,
  CircleDotIcon,
  ClockIcon,
  SquareIcon,
  UsersIcon,
  XCircleIcon,
} from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { useEnvironmentScope } from "~/state/session";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../ui/collapsible";
import { MiddleTruncate } from "../../ui/middle-truncate";
import { toastManager } from "../../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../ui/tooltip";
import { AgentElapsed } from "../AgentElapsed";

export type MissionControlChildRunStatus =
  | "queued"
  | "preparing"
  | "starting"
  | "running"
  | "waiting"
  | "pending"
  | "completed"
  | "failed"
  | "error"
  | "cancelled"
  | "interrupted"
  | "idle";

export interface MissionControlChildRun {
  readonly id: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly subagentId?: NodeId | null;
  readonly title: string;
  readonly role: string | null;
  readonly specialistRole?: SpecialistAgentRoleId | null;
  readonly status: MissionControlChildRunStatus;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
}

export interface MissionControlChildRunsStripProps {
  readonly environmentId: EnvironmentId;
  readonly parentThreadId: ThreadId;
  readonly runs: ReadonlyArray<MissionControlChildRun>;
  readonly onOpenThread?: (threadId: ThreadId) => void;
}

const SPECIALIST_ROLE_ID_SET: ReadonlySet<string> = new Set(SPECIALIST_AGENT_ROLE_IDS);

function resolveChildRunRoleDisplay(
  role: string | null,
  specialistRole?: SpecialistAgentRoleId | null,
): {
  readonly label: string;
  readonly specialistRoleId: SpecialistAgentRoleId | null;
} | null {
  if (specialistRole != null) {
    return {
      label: formatSpecialistRoleLabel(specialistRole),
      specialistRoleId: specialistRole,
    };
  }
  const trimmed = role?.trim();
  if (!trimmed) return null;
  const normalized = trimmed.toLowerCase();
  if (SPECIALIST_ROLE_ID_SET.has(normalized)) {
    const roleId = normalized as SpecialistAgentRoleId;
    return {
      label: formatSpecialistRoleLabel(roleId),
      specialistRoleId: roleId,
    };
  }
  return {
    label: trimmed,
    specialistRoleId: null,
  };
}

const ACTIVE_RUN_STATUSES: ReadonlySet<MissionControlChildRunStatus> = new Set([
  "queued",
  "preparing",
  "starting",
  "running",
  "waiting",
  "pending",
]);

function isActiveRunStatus(status: MissionControlChildRunStatus): boolean {
  return ACTIVE_RUN_STATUSES.has(status);
}

function toSubagentElapsedStatus(
  status: MissionControlChildRunStatus,
): OrchestrationV2Subagent["status"] {
  switch (status) {
    case "queued":
    case "pending":
      return "pending";
    case "preparing":
    case "starting":
    case "running":
      return "running";
    case "waiting":
      return "waiting";
    case "completed":
      return "completed";
    case "failed":
    case "error":
      return "failed";
    case "cancelled":
      return "cancelled";
    case "interrupted":
      return "interrupted";
    case "idle":
      return "idle";
  }
}

function RunStatusIcon({ status }: { readonly status: MissionControlChildRunStatus }) {
  switch (status) {
    case "preparing":
    case "starting":
    case "running":
      return <CircleDotIcon className="size-3.5 shrink-0 text-info" aria-hidden="true" />;
    case "queued":
    case "pending":
    case "waiting":
      return <ClockIcon className="size-3.5 shrink-0 text-warning" aria-hidden="true" />;
    case "completed":
    case "idle":
      return <CheckCircle2Icon className="size-3.5 shrink-0 text-success" aria-hidden="true" />;
    case "failed":
    case "error":
      return <XCircleIcon className="size-3.5 shrink-0 text-destructive" aria-hidden="true" />;
    case "cancelled":
    case "interrupted":
      return <BanIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />;
  }
}

export function MissionControlChildRunsStrip({
  environmentId,
  parentThreadId,
  runs,
  onOpenThread,
}: MissionControlChildRunsStripProps) {
  const gt = useGT();
  const navigate = useNavigate();
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const interruptTurn = useAtomCommand(threadEnvironment.interruptTurn, {
    reportFailure: false,
  });
  const [stoppingId, setStoppingId] = useState<string | null>(null);
  const [finishedOpen, setFinishedOpen] = useState(false);

  if (runs.length === 0) return null;

  const activeRuns = runs.filter((run) => isActiveRunStatus(run.status));
  const finishedRuns = runs.filter((run) => !isActiveRunStatus(run.status));

  const statusLabel = (status: MissionControlChildRunStatus): string => {
    switch (status) {
      case "preparing":
      case "starting":
        return gt("Starting");
      case "running":
        return gt("Running");
      case "queued":
      case "pending":
        return gt("Queued");
      case "waiting":
        return gt("Waiting");
      case "completed":
        return gt("Completed");
      case "failed":
      case "error":
        return gt("Failed");
      case "cancelled":
      case "interrupted":
        return gt("Stopped");
      case "idle":
        return gt("Idle");
    }
  };

  const openRunThread = (run: MissionControlChildRun) => {
    if (onOpenThread) {
      onOpenThread(run.threadId);
      return;
    }
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(run.environmentId, run.threadId)),
    });
  };

  const stopRun = async (run: MissionControlChildRun) => {
    if (!canOperate || stoppingId !== null) return;
    setStoppingId(run.id);
    const result = await interruptTurn({
      environmentId: run.environmentId,
      input:
        run.subagentId != null
          ? { threadId: parentThreadId, subagentId: run.subagentId }
          : { threadId: run.threadId },
    });
    setStoppingId(null);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt("Could not stop child run"),
      });
    }
  };

  const renderRunRow = (run: MissionControlChildRun) => {
    const active = isActiveRunStatus(run.status);
    const label = statusLabel(run.status);
    const roleDisplay = resolveChildRunRoleDisplay(run.role, run.specialistRole);
    const elapsedAgent = {
      status: toSubagentElapsedStatus(run.status),
      startedAt: run.startedAt,
      completedAt: run.completedAt,
    };

    return (
      <li
        key={run.id}
        className="min-w-0 max-w-full rounded-md border border-border/60 bg-muted/20 p-1.5"
      >
        <div className="flex min-w-0 items-center gap-1.5">
          <button
            type="button"
            onClick={() => openRunThread(run)}
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-sm text-left text-xs text-foreground hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <RunStatusIcon status={run.status} />
            <span className="sr-only">{label}: </span>
            <MiddleTruncate value={run.title} showTitle={false} className="min-w-0 flex-1" />
          </button>
          {active ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant="ghost-destructive"
                    size="micro"
                    disabled={!canOperate || stoppingId === run.id}
                    aria-label={gt("Stop {title}", { title: run.title })}
                    onClick={() => void stopRun(run)}
                  />
                }
              >
                <SquareIcon aria-hidden="true" />
                <span>{gt("Stop")}</span>
              </TooltipTrigger>
              <TooltipPopup side="top">
                {canOperate
                  ? gt("Stop this child run")
                  : gt("Stopping child runs is not permitted on this connection.")}
              </TooltipPopup>
            </Tooltip>
          ) : null}
        </div>
        <div className="mt-1 flex min-w-0 flex-wrap items-center gap-1 text-2xs text-muted-foreground">
          {roleDisplay !== null ? (
            <Badge
              size="sm"
              variant={roleDisplay.specialistRoleId !== null ? "info" : "secondary"}
              data-specialist-role={roleDisplay.specialistRoleId ?? undefined}
            >
              {roleDisplay.label}
            </Badge>
          ) : null}
          <span>{label}</span>
          {run.startedAt !== null ? (
            <span className="tabular-nums text-muted-foreground">
              <AgentElapsed agent={elapsedAgent} compact />
            </span>
          ) : null}
        </div>
      </li>
    );
  };

  return (
    <div data-slot="mission-control-child-runs" className="min-w-0 max-w-full space-y-1.5">
      <div className="flex min-w-0 items-center justify-between gap-1 text-xs font-medium text-foreground/90">
        <span className="flex min-w-0 items-center gap-1">
          <UsersIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="truncate">{gt("Active runs")}</span>
        </span>
        <span className="shrink-0 tabular-nums text-2xs text-muted-foreground">
          {activeRuns.length}/{runs.length}
        </span>
      </div>

      {activeRuns.length > 0 ? (
        <ul aria-label={gt("Active child runs")} className="min-w-0 max-w-full space-y-1">
          {activeRuns.map(renderRunRow)}
        </ul>
      ) : null}

      {finishedRuns.length > 0 ? (
        <Collapsible open={finishedOpen} onOpenChange={setFinishedOpen}>
          <CollapsibleTrigger className="flex w-full min-w-0 items-center justify-between gap-1 rounded-sm py-0.5 text-left text-2xs font-medium text-muted-foreground hover:text-foreground">
            <span className="truncate">
              {gt("Finished runs ({count})", { count: String(finishedRuns.length) })}
            </span>
            <ChevronDownIcon
              aria-hidden="true"
              className={cn(
                "size-3.5 shrink-0 transition-transform motion-reduce:transition-none",
                !finishedOpen && "-rotate-90",
              )}
            />
          </CollapsibleTrigger>
          <CollapsiblePanel>
            <ul
              aria-label={gt("Finished child runs")}
              className="mt-1 min-w-0 max-w-full space-y-1"
            >
              {finishedRuns.map(renderRunRow)}
            </ul>
          </CollapsiblePanel>
        </Collapsible>
      ) : null}
    </div>
  );
}
