import {
  type OrchestrationV2Actor,
  type OrchestrationV2CreationSource,
  type OrchestrationV2LinkedSender,
  type ScheduledTaskId,
  type ThreadId,
  type TurnItemId,
  withMessageSenderNote,
} from "@egresscode/contracts";

const LEADING_COMMAND = /^\s*(?:\/|\p{Sc}[a-zA-Z0-9:_-]*[a-zA-Z])/u;
const textEncoder = new TextEncoder();

export const CODEX_MESSAGE_REFERENCE_MIN_BYTES = 1200;
export const CODEX_TASK_STATUS_INLINE_CAP_BYTES = 16_384;
// Leaves >= 4 KiB under CODEX_TASK_STATUS_INLINE_CAP_BYTES (16,384) for task_status metadata.
export const CODEX_TASK_STATUS_INLINE_SAFE_BYTES = 12_288;

const utf8Bytes = (text: string): number => textEncoder.encode(text).length;
const jsonUtf8Bytes = (value: unknown): number => utf8Bytes(JSON.stringify(value));

export const isCodexDriver = (driver: string | undefined): boolean => driver === "codex";

export interface CodexMessageReferenceMessage {
  readonly createdBy: OrchestrationV2Actor;
  readonly creationSource: OrchestrationV2CreationSource;
  readonly scheduledTaskId?: ScheduledTaskId | undefined;
  readonly senderThreadId?: ThreadId | undefined;
  readonly linkedSender?: OrchestrationV2LinkedSender | undefined;
}

export interface ProjectCodexAgentMessageInput {
  readonly driver: string | undefined;
  readonly message: CodexMessageReferenceMessage;
  readonly text: string;
  readonly threadId?: ThreadId | string | undefined;
  readonly itemId?: TurnItemId | string | undefined;
  readonly persistedText?: string | undefined;
  readonly hasComposerContext?: boolean | undefined;
  readonly retrievable?: boolean | undefined;
  readonly minBytes?: number | undefined;
}

export interface ProjectCodexAgentMessageResult {
  readonly text: string;
  readonly projected: boolean;
}

export function formatCodexMessageReference(input: {
  readonly threadId: string;
  readonly itemId: string;
  readonly bodyBytes: number;
}): string {
  return `[Message body omitted (${input.bodyBytes} bytes). Read exact full text with ec_thread_read({ threadId: ${JSON.stringify(input.threadId)}, itemId: ${JSON.stringify(input.itemId)}, maxCharsPerItem: 20000 }). If textTruncated is true, continue with textOffset: nextTextOffset until nextTextOffset is null.]`;
}

export function isCodexAgentMessageCandidate(input: {
  readonly driver: string | undefined;
  readonly message: CodexMessageReferenceMessage;
  readonly text: string;
  readonly hasComposerContext?: boolean | undefined;
  readonly minBytes?: number | undefined;
}): boolean {
  if (!isCodexDriver(input.driver)) return false;
  const { message } = input;
  if (message.createdBy !== "agent") return false;
  const isInterThreadOrTool =
    message.senderThreadId !== undefined ||
    message.linkedSender !== undefined ||
    message.creationSource === "mcp";
  if (!isInterThreadOrTool || message.scheduledTaskId !== undefined) return false;
  if (input.hasComposerContext === true || LEADING_COMMAND.test(input.text)) return false;
  const minBytes = input.minBytes ?? CODEX_MESSAGE_REFERENCE_MIN_BYTES;
  return utf8Bytes(input.text) > minBytes;
}

// Only shortens Codex agent-sent text when receiver-scoped ec_thread_read returns the exact body.
export function projectCodexAgentMessageText(
  input: ProjectCodexAgentMessageInput,
): ProjectCodexAgentMessageResult {
  const fallback = (): ProjectCodexAgentMessageResult => ({
    text: withMessageSenderNote(input.message, input.text),
    projected: false,
  });
  if (!isCodexAgentMessageCandidate(input)) return fallback();
  if (
    input.retrievable !== true ||
    !input.threadId ||
    !input.itemId ||
    input.persistedText !== input.text
  ) {
    return fallback();
  }
  const bodyBytes = utf8Bytes(input.text);
  const reference = formatCodexMessageReference({
    threadId: input.threadId,
    itemId: input.itemId,
    bodyBytes,
  });
  if (utf8Bytes(reference) >= bodyBytes) return fallback();
  return {
    text: withMessageSenderNote(input.message, reference),
    projected: true,
  };
}

export interface CanRetrieveFullTaskReportInput {
  readonly driver: string | undefined;
  readonly taskId: string;
  readonly summary: string;
  readonly inlineCapBytes?: number | undefined;
  readonly safeBytes?: number | undefined;
  readonly receipt?: unknown;
  readonly latestTerminalSummary?: string | null | undefined;
  readonly taskStatusResult?: { readonly summary?: string | null } | undefined;
}

export function canRetrieveFullTaskReportViaTaskStatus(
  input: CanRetrieveFullTaskReportInput,
): boolean {
  if (!isCodexDriver(input.driver)) return false;
  if (!input.taskId || input.summary.length === 0) return false;
  if (input.taskStatusResult === undefined) return false;
  if (input.taskStatusResult.summary !== input.summary) return false;
  const inlineCapBytes = input.inlineCapBytes ?? CODEX_TASK_STATUS_INLINE_CAP_BYTES;
  return jsonUtf8Bytes(input.taskStatusResult) <= inlineCapBytes;
}

export function formatCodexTaskReportReference(input: {
  readonly taskId: string;
  readonly summaryBytes: number;
}): string {
  return `[Report summary omitted (${input.summaryBytes} bytes). Read the full report with task_status({ taskId: ${JSON.stringify(input.taskId)}, includeFullTranscript: true }).]`;
}
