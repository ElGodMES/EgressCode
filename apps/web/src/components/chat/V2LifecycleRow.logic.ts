import { msg } from "gt-react";
import type {
  OrchestrationV2Notification,
  OrchestrationV2Subagent,
  OrchestrationV2TurnItem,
} from "@egresscode/contracts";
import * as DateTime from "effect/DateTime";

const ACTIVE_SUBAGENT_STATUSES = new Set<OrchestrationV2Subagent["status"]>([
  "pending",
  "running",
  "waiting",
]);

/** Claude can reuse resumed agent ids. Active agents may already be reporting progress from a later run. */
function subagentResumedSince(
  agent: Pick<OrchestrationV2Subagent, "status" | "startedAt">,
  notifiedAt: string,
): boolean {
  if (ACTIVE_SUBAGENT_STATUSES.has(agent.status)) return true;
  if (agent.startedAt === null) return false;
  const notifiedAtMillis = Date.parse(notifiedAt);
  return (
    !Number.isNaN(notifiedAtMillis) && DateTime.toEpochMillis(agent.startedAt) > notifiedAtMillis
  );
}

const NOTIFICATION_OUTCOME_STATUS: Record<
  OrchestrationV2Notification["outcome"],
  OrchestrationV2TurnItem["status"] | null
> = {
  completed: "completed",
  failed: "failed",
  cancelled: "cancelled",
  updated: null,
  unknown: null,
};

const NOTIFICATION_OUTCOME_LABEL: Record<OrchestrationV2Notification["outcome"], string> = {
  completed: msg("Finished", { $context: "subagent task outcome" }),
  failed: msg("Failed", { $context: "subagent task outcome" }),
  cancelled: msg("Stopped", { $context: "subagent task outcome" }),
  updated: msg("Updated", { $context: "subagent task outcome" }),
  unknown: msg("Finished", { $context: "subagent task outcome" }),
};

export function subagentNotificationEvent(
  agent: Pick<OrchestrationV2Subagent, "status" | "startedAt">,
  notification: {
    readonly outcome: OrchestrationV2Notification["outcome"];
    readonly createdAt: string;
    readonly historicalDetail: string | null;
  },
) {
  return {
    status: NOTIFICATION_OUTCOME_STATUS[notification.outcome],
    label: NOTIFICATION_OUTCOME_LABEL[notification.outcome],
    createdAt: notification.createdAt,
    detail: subagentResumedSince(agent, notification.createdAt)
      ? notification.historicalDetail
      : undefined,
  };
}
