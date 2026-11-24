import type { RuntimeMode } from "@egresscode/contracts";
import type * as AcpSchema from "effect-acp/compat";
import {
  acpPermissionDisposition,
  type AcpPermissionDisposition,
  type AcpRuntimePolicy,
} from "@egresscode/provider-acp/server/clientPolicy";
import type { AcpToolCallState } from "@egresscode/provider-acp/server/runtimeModel";
import type { AcpAdapterV2SubagentUpdate } from "@egresscode/provider-acp/server/adapter";

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function normalizeDevinSessionUpdate(
  notification: AcpSchema.SessionNotification,
): AcpSchema.SessionNotification {
  const update = notification.update;
  const meta = record("_meta" in update ? update._meta : undefined);
  const parentAgentId = record(meta?.["cognition.ai/subagent_context"])?.parentAgentId;
  const routed =
    typeof parentAgentId === "string" && parentAgentId !== "root"
      ? { ...notification, sessionId: parentAgentId }
      : notification;
  const messageId = meta?.["cognition.ai/streamingMessageId"];
  if (
    (update.sessionUpdate === "agent_message_chunk" ||
      update.sessionUpdate === "agent_thought_chunk") &&
    typeof messageId === "string"
  ) {
    return { ...routed, update: { ...update, messageId } };
  }
  return routed;
}

export function normalizeDevinToolCall(tool: AcpToolCallState): AcpToolCallState {
  const name = record(tool.data.meta)?.["cognition.ai/inferenceToolName"];
  const title = typeof name === "string" ? name.trim() : "";
  if (
    !title ||
    (tool.title &&
      tool.title !== "Tool" &&
      !tool.title.startsWith("Running ") &&
      !tool.title.startsWith("mcp__"))
  ) {
    return tool;
  }
  const dataTitle = tool.data.title;
  const data =
    typeof dataTitle !== "string" ||
    !dataTitle.trim() ||
    dataTitle === "Tool" ||
    dataTitle.startsWith("Running ")
      ? { ...tool.data, title }
      : tool.data;
  return { ...tool, title, data };
}

export function extractDevinSubagentUpdate(
  tool: AcpToolCallState,
): AcpAdapterV2SubagentUpdate | undefined {
  const meta = record(tool.data.meta);
  const completed = record(meta?.["cognition.ai/subagent_completed"]);
  const started = record(meta?.["cognition.ai/subagent_started"]);
  const data = completed ?? started;
  if (typeof data?.agentId !== "string") return undefined;
  return {
    nativeTaskId: data.agentId,
    childSessionId: data.agentId,
    prompt: typeof started?.task === "string" ? started.task : "",
    title: typeof started?.title === "string" ? started.title : null,
    model: typeof started?.model === "string" ? started.model : null,
    status: completed ? (completed.success === false ? "failed" : "completed") : "running",
    result: typeof completed?.summary === "string" ? completed.summary : null,
  };
}

function isDevinExitPlanModeRequest(request: AcpSchema.RequestPermissionRequest): boolean {
  if (request.toolCall.kind === "switch_mode") return true;
  if (
    request.options.some((option) => {
      const optionId = option.optionId.trim();
      return optionId === "plan_bypass" || optionId === "plan_accept_edits";
    })
  ) {
    return true;
  }
  const title = request.toolCall.title?.trim().toLowerCase();
  if (title === "exit plan mode" || title === "exit_plan_mode") return true;
  const inferenceToolName = record(request.toolCall._meta)?.["cognition.ai/inferenceToolName"];
  return (
    typeof inferenceToolName === "string" &&
    inferenceToolName.trim().toLowerCase() === "exit_plan_mode"
  );
}

function isReadOnlyDevinPolicy(policy: AcpRuntimePolicy): boolean {
  if (policy.interactionMode === "plan") return true;
  if (record(policy.sandboxPolicy)?.type === "readOnly") return true;
  switch (policy.delegatedRole?.trim().toLowerCase()) {
    case "planner":
    case "inspector":
    case "inspector leaf":
    case "reviewer":
    case "review":
      return true;
    default:
      return false;
  }
}

/** Never let Devin's native exit_plan_mode flip a read-only or delegated plan session into Code mode. */
export function devinPermissionDisposition(
  policy: AcpRuntimePolicy,
  request: AcpSchema.RequestPermissionRequest,
): AcpPermissionDisposition {
  if (isDevinExitPlanModeRequest(request) && isReadOnlyDevinPolicy(policy)) {
    return "deny";
  }
  return acpPermissionDisposition(policy, request);
}

// Devin's plan exit offers several allow_once options in no promised order; EC never answers with bypass.
export function devinAnswerablePermissionOptions(
  request: AcpSchema.RequestPermissionRequest,
): ReadonlyArray<AcpSchema.PermissionOption> {
  return request.options.filter((option) => option.optionId.trim() !== "plan_bypass");
}

/** Standard Devin modes still gate tools via session/request_permission; bypass skips approval. */
export function devinRuntimeModeForSessionMode(modeId: string): RuntimeMode | undefined {
  const normalized = modeId.trim().toLowerCase();
  if (!normalized) return undefined;
  if (/bypass/i.test(normalized)) {
    return "full-access";
  }
  switch (normalized) {
    case "plan":
    case "smart":
    case "code":
      return "approval-required";
    default:
      return undefined;
  }
}
