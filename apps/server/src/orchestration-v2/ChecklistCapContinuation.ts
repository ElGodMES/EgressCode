import {
  CommandId,
  MessageId,
  type OrchestrationV2Command,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2StoredEvent,
  type ThreadId,
} from "@egresscode/contracts";

const commandPrefix = "server:checklist-cap-continuation:";
const messagePrefix = "message:checklist-cap-continuation:";
const legacyCommandPrefix = "server:checklist-cap-approved:";
const legacyMessagePrefix = "message:checklist-cap-approved:";

export function checklistCapContinuationIds(threadId: ThreadId, requestId: string) {
  return {
    commandId: CommandId.make(`${commandPrefix}${threadId}:${requestId}`),
    messageId: MessageId.make(`${messagePrefix}${threadId}:${requestId}`),
  };
}

type ContinuationMessage = Pick<
  Extract<OrchestrationV2Command, { type: "message.dispatch" }>,
  "commandId" | "messageId" | "threadId" | "text"
>;

export function legacyChecklistCapContinuation(message: ContinuationMessage) {
  if (!message.commandId.startsWith(commandPrefix)) return undefined;
  const key = message.commandId.slice(commandPrefix.length);
  if (message.messageId !== `${messagePrefix}${key}`) return undefined;
  return {
    ...message,
    commandId: CommandId.make(`${legacyCommandPrefix}${key}`),
    messageId: MessageId.make(`${legacyMessagePrefix}${key}`),
  };
}

export function hasChecklistCapContinuation(
  events: ReadonlyArray<OrchestrationV2StoredEvent>,
  expected: ContinuationMessage,
): boolean {
  return events.some(
    ({ commandId, event }) =>
      commandId === expected.commandId &&
      event.type === "message.updated" &&
      event.threadId === expected.threadId &&
      event.payload.threadId === expected.threadId &&
      event.payload.id === expected.messageId &&
      event.payload.role === "user" &&
      event.payload.createdBy === "agent" &&
      event.payload.creationSource === "server" &&
      (event.payload.teamRequestText ?? event.payload.text) === expected.text,
  );
}

export function isReservedChecklistCapCommandId(commandId: CommandId): boolean {
  return commandId.startsWith(commandPrefix) || commandId.startsWith(legacyCommandPrefix);
}

const refusalPrefix = (messageId: MessageId) =>
  `Checklist cap continuation ${messageId} was refused: `;

export function checklistCapRefusalError(messageId: MessageId, error: string) {
  return `${refusalPrefix(messageId)}${error}`;
}

// A rejected receipt has no events, so only this marker proves the refusal was the continuation's.
export function isChecklistCapRefusal(error: string | null, messageId: MessageId): boolean {
  return error?.startsWith(refusalPrefix(messageId)) === true;
}

export function isReservedChecklistCapMessageId(messageId: MessageId | undefined): boolean {
  return (
    messageId !== undefined &&
    (messageId.startsWith(messagePrefix) || messageId.startsWith(legacyMessagePrefix))
  );
}

export function usesReservedChecklistCapIds(command: OrchestrationV2ServerCommand): boolean {
  if (isReservedChecklistCapCommandId(command.commandId)) return true;
  switch (command.type) {
    case "message.dispatch":
      return isReservedChecklistCapMessageId(command.messageId);
    case "thread.create":
      return isReservedChecklistCapMessageId(command.initialMessage?.messageId);
    case "thread.metadata.update":
      return isReservedChecklistCapMessageId(command.continuation?.messageId);
    default:
      return false;
  }
}
