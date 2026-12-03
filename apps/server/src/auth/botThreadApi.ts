import type {
  OrchestrationProjectShell,
  OrchestrationV2ConversationMessage,
  OrchestrationV2PlanArtifact,
  OrchestrationV2Run,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadShell,
} from "@egresscode/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
const BOT_ET_ZONE = "America/New_York" as const;
const BOT_MESSAGE_PAGE_DEFAULT = 50;
const BOT_MESSAGE_PAGE_MAX = 200;
export const BOT_WAIT_MAX_TIMEOUT_MS = 3_600_000;

const compareMessages = (
  left: OrchestrationV2ConversationMessage,
  right: OrchestrationV2ConversationMessage,
) => {
  const byTime = DateTime.Order(left.createdAt, right.createdAt);
  if (byTime !== 0) {
    return byTime;
  }
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
};

export function formatBotEtIso(instant: DateTime.Utc): string {
  const zoned = DateTime.setZoneNamed(instant, BOT_ET_ZONE);
  return Option.match(zoned, {
    onNone: () => DateTime.formatIso(instant),
    onSome: (value) => DateTime.formatIsoOffset(value),
  });
}

function resolveLatestTodoListPlan(input: {
  readonly plans: ReadonlyArray<OrchestrationV2PlanArtifact>;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
}) {
  const runOrdinals = new Map(input.runs.map((run) => [run.id, run.ordinal]));
  let latest: (typeof input.plans)[number] | undefined;
  let latestOrdinal = -1;
  for (const plan of input.plans) {
    const ordinal = plan.runId === null ? undefined : runOrdinals.get(plan.runId);
    if (
      plan.kind === "todo_list" &&
      plan.status !== "superseded" &&
      ordinal !== undefined &&
      ordinal >= latestOrdinal
    ) {
      latest = plan;
      latestOrdinal = ordinal;
    }
  }
  return latest?.kind === "todo_list" ? latest : undefined;
}

export function botChecklistFromProjection(projection: OrchestrationV2ThreadProjection) {
  const plan = resolveLatestTodoListPlan({
    plans: projection.plans,
    runs: projection.runs,
  });
  if (plan === undefined) {
    return { items: [] as const };
  }
  return {
    items: plan.steps.map((step) => ({
      id: step.id,
      text: step.text,
      status: step.status,
    })),
  };
}

export function botSubagentsFromProjection(projection: OrchestrationV2ThreadProjection) {
  return projection.subagents.map((subagent: OrchestrationV2Subagent) => ({
    id: subagent.id,
    status: subagent.status,
  }));
}

export function mapBotConversationMessage(message: OrchestrationV2ConversationMessage) {
  return {
    id: message.id,
    role: message.role,
    text: message.text,
    createdAt: formatBotEtIso(message.createdAt),
  };
}

export type BotConversationMessageWire = ReturnType<typeof mapBotConversationMessage>;

export class BotInvalidMessageCursorError extends Schema.TaggedError<
  BotInvalidMessageCursorError,
  { readonly brand: unique symbol }
>()("BotInvalidMessageCursorError", {}) {}

export function pageBotThreadMessages(input: {
  readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
  readonly cursor?: string | undefined;
  readonly limit?: number | undefined;
}) {
  const limit = Math.min(
    Math.max(input.limit ?? BOT_MESSAGE_PAGE_DEFAULT, 1),
    BOT_MESSAGE_PAGE_MAX,
  );
  const sorted = [...input.messages].sort(compareMessages);
  let start = 0;
  if (input.cursor !== undefined && input.cursor.length > 0) {
    const index = sorted.findIndex((message) => message.id === input.cursor);
    if (index < 0) {
      throw new BotInvalidMessageCursorError();
    }
    start = index + 1;
  }
  const slice = sorted.slice(start, start + limit);
  const nextIndex = start + slice.length;
  return {
    messages: slice.map(mapBotConversationMessage),
    nextCursor: nextIndex < sorted.length ? (sorted[nextIndex - 1]?.id ?? null) : null,
  };
}

export function isBotWaitReplyMessage(
  message: OrchestrationV2ConversationMessage,
  baselineIds: ReadonlySet<string>,
) {
  return !baselineIds.has(message.id) && message.role === "assistant";
}

export function findNewBotWaitReply(
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
  baselineIds: ReadonlySet<string>,
) {
  const sorted = [...messages].sort(compareMessages);
  for (const message of sorted) {
    if (isBotWaitReplyMessage(message, baselineIds)) {
      return mapBotConversationMessage(message);
    }
  }
  return null;
}

export function mapBotThreadShellSummary(thread: OrchestrationV2ThreadShell) {
  return {
    id: thread.id,
    title: thread.title,
    status: thread.status,
    updatedAt: formatBotEtIso(thread.updatedAt),
  };
}

export function formatBotPrefixedMessageText(botName: string, callerText: string) {
  return `[Bot: ${botName}] ${callerText}`;
}

export function shellRowForThread(
  snapshot: {
    readonly threads: ReadonlyArray<OrchestrationV2ThreadShell>;
    readonly archivedThreads: ReadonlyArray<OrchestrationV2ThreadShell>;
  },
  threadId: string,
) {
  return (
    snapshot.threads.find((thread) => thread.id === threadId) ??
    snapshot.archivedThreads.find((thread) => thread.id === threadId)
  );
}

export function selectDefaultBotProjectShell(
  shells: ReadonlyArray<OrchestrationProjectShell>,
): OrchestrationProjectShell | undefined {
  const active = shells.filter((shell) => shell.archivedAt == null);
  if (active.length === 0) {
    return undefined;
  }
  const pinned = active.filter((shell) => shell.pinnedAt != null);
  const pool = pinned.length > 0 ? pinned : active;
  const sorted = [...pool].sort((left, right) => {
    if (pinned.length > 0) {
      return DateTime.Order(
        DateTime.makeUnsafe(right.pinnedAt!),
        DateTime.makeUnsafe(left.pinnedAt!),
      );
    }
    return DateTime.Order(
      DateTime.makeUnsafe(right.updatedAt),
      DateTime.makeUnsafe(left.updatedAt),
    );
  });
  return sorted[0];
}
