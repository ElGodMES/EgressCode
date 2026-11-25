import {
  isDelegatedAppThread,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type ProviderInteractionMode,
} from "@egresscode/contracts";

/**
 * A plan-mode root woken by finished delegated or background work runs that wake turn in default
 * mode so it can act on the result; the thread's own mode is left unchanged.
 */
export const reactiveWakeInteractionMode = (
  thread: Pick<OrchestrationV2AppThread, "lineage" | "delegatedFrom">,
  message:
    | Pick<OrchestrationV2ConversationMessage, "createdBy" | "delegatedCompletion" | "notification">
    | undefined,
  interactionMode: ProviderInteractionMode,
): ProviderInteractionMode => {
  if (interactionMode !== "plan" || isDelegatedAppThread(thread)) return interactionMode;
  if (message === undefined || message.createdBy === "user") return interactionMode;
  const notificationKind = message.notification?.source.kind;
  const isReactiveWake =
    message.delegatedCompletion !== undefined ||
    notificationKind === "delegated_task" ||
    notificationKind === "background_task";
  return isReactiveWake ? "default" : interactionMode;
};
