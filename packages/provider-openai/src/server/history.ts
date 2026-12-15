import type {
  ProjectId,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
} from "@egresscode/contracts";
import type {
  ResponseFunctionToolCall,
  ResponseInputItem,
  ResponseOutputItem,
  ResponseOutputMessage,
  ResponseReasoningItem,
} from "openai/resources/responses/responses";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import type { OpenAIConnectionTarget } from "./sdk.ts";

export const OpenAIHistoryItemKind = Schema.Literals([
  "user_message",
  "assistant_message",
  "reasoning",
  "function_call",
  "function_call_output",
  "handoff",
]);
export type OpenAIHistoryItemKind = typeof OpenAIHistoryItemKind.Type;

export const OpenAIHistoryStatus = Schema.Literals(["committed", "interrupted"]);
export type OpenAIHistoryStatus = typeof OpenAIHistoryStatus.Type;

export class OpenAIHistoryError extends Schema.TaggedError<
  OpenAIHistoryError,
  { readonly brand: unique symbol }
>()("OpenAIHistoryError", {
  operation: Schema.String,
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }
}

export interface OpenAIHistoryScope {
  readonly providerThreadId: ProviderThreadId;
  readonly providerInstanceId: ProviderInstanceId;
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
  readonly targetKey: string;
}

export interface OpenAIHistoryEntry {
  readonly providerTurnId: ProviderTurnId | null;
  readonly runOrdinal: number;
  readonly itemIndex: number;
  readonly itemKind: OpenAIHistoryItemKind;
  readonly callId: string | null;
  readonly status: OpenAIHistoryStatus;
  readonly payload: ResponseInputItem;
  readonly createdAtMs: number;
}

export interface OpenAIHistoryStoreService {
  readonly load: (
    scope: OpenAIHistoryScope,
  ) => Effect.Effect<ReadonlyArray<OpenAIHistoryEntry>, OpenAIHistoryError>;
  readonly append: (input: {
    readonly scope: OpenAIHistoryScope;
    readonly entries: ReadonlyArray<OpenAIHistoryEntry>;
  }) => Effect.Effect<void, OpenAIHistoryError>;
  /**
   * Atomically remove an in-flight `status = 'interrupted'` journal row for `callId` and insert
   * its settled committed entries exactly once. Returns `false` if no pending row existed.
   */
  readonly settlePendingCall: (input: {
    readonly scope: OpenAIHistoryScope;
    readonly callId: string;
    readonly committedEntries: ReadonlyArray<OpenAIHistoryEntry>;
  }) => Effect.Effect<boolean, OpenAIHistoryError>;
  /** Remove reconciled `status = 'interrupted'` journal rows for the given callIds. */
  readonly clearInterruptedCalls: (input: {
    readonly scope: OpenAIHistoryScope;
    readonly callIds: ReadonlyArray<string>;
  }) => Effect.Effect<void, OpenAIHistoryError>;
  readonly rollback: (input: {
    readonly scope: OpenAIHistoryScope;
    readonly keepThroughRunOrdinal: number;
    readonly keepThroughProviderTurnId?: ProviderTurnId | undefined;
  }) => Effect.Effect<void, OpenAIHistoryError>;
  readonly fork: (input: {
    readonly sourceScope: OpenAIHistoryScope;
    readonly targetScope: OpenAIHistoryScope;
    readonly throughRunOrdinal?: number | undefined;
    readonly throughProviderTurnId?: ProviderTurnId | undefined;
    readonly preserveUnresolvedInterruptedCalls?: boolean | undefined;
  }) => Effect.Effect<void, OpenAIHistoryError>;
  readonly clear: (scope: OpenAIHistoryScope) => Effect.Effect<void, OpenAIHistoryError>;
}

export class OpenAIHistoryStore extends Context.Service<
  OpenAIHistoryStore,
  OpenAIHistoryStoreService
>()("@egresscode/provider-openai/server/history/OpenAIHistoryStore") {}

export function formatOpenAIHistoryTargetKey(target: OpenAIConnectionTarget): string {
  const org = target.organizationId?.trim() || "";
  const project = target.projectId?.trim() || "";
  return `org=${org}|project=${project}`;
}

export function makeUserMessageHistoryPayload(text: string): ResponseInputItem {
  return {
    type: "message",
    role: "user",
    content: [{ type: "input_text", text }],
  };
}

export function makeAssistantMessageHistoryPayload(text: string): ResponseInputItem {
  return {
    type: "message",
    role: "assistant",
    content: [{ type: "output_text", text, annotations: [] }],
    status: "completed",
  } as unknown as ResponseInputItem;
}

export function makeAssistantOutputMessageHistoryPayload(
  item: ResponseOutputMessage,
): ResponseInputItem | null {
  const content: ResponseOutputMessage["content"] = [];
  for (const part of item.content) {
    if (part.type === "output_text" && typeof part.text === "string") {
      content.push({
        type: "output_text",
        text: part.text,
        annotations: Array.isArray(part.annotations) ? [...part.annotations] : [],
        ...(part.logprobs !== undefined ? { logprobs: [...part.logprobs] } : {}),
      });
    } else if (part.type === "refusal" && typeof part.refusal === "string") {
      content.push({
        type: "refusal",
        refusal: part.refusal,
      });
    }
  }
  if (content.length === 0) {
    return null;
  }
  return {
    type: "message",
    role: "assistant",
    id: item.id,
    status: item.status ?? "completed",
    ...(item.phase === "commentary" || item.phase === "final_answer" ? { phase: item.phase } : {}),
    content,
  };
}

export function makeFunctionCallHistoryPayload(
  call: Pick<ResponseFunctionToolCall, "call_id" | "name" | "arguments"> & {
    readonly id?: string | undefined;
    readonly status?: ResponseFunctionToolCall["status"] | undefined;
  },
): ResponseInputItem {
  return {
    type: "function_call",
    ...(call.id ? { id: call.id } : {}),
    call_id: call.call_id,
    name: call.name,
    arguments: call.arguments,
    ...(call.status ? { status: call.status } : {}),
  };
}

export function canonicalizeOpenAIJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => canonicalizeOpenAIJsonValue(entry));
  }
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const entry = record[key];
      if (entry !== undefined) {
        sorted[key] = canonicalizeOpenAIJsonValue(entry);
      }
    }
    return sorted;
  }
  return value;
}

export function canonicalizeOpenAIToolArguments(args: Readonly<Record<string, unknown>>): string {
  return JSON.stringify(canonicalizeOpenAIJsonValue(args));
}

export function tryCanonicalizeOpenAIToolArgumentsJson(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return "{}";
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    return canonicalizeOpenAIToolArguments(parsed as Record<string, unknown>);
  } catch {
    return null;
  }
}

function redactHistorySecretText(text: string, secretHeader?: string | undefined): string {
  let sanitized = text;
  if (secretHeader && secretHeader.trim().length > 0) {
    sanitized = sanitized.split(secretHeader).join("[REDACTED]");
    const bareToken = secretHeader.replace(/^Bearer\s+/i, "").trim();
    if (bareToken.length >= 8) {
      sanitized = sanitized.split(bareToken).join("[REDACTED]");
    }
  }
  sanitized = sanitized.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [REDACTED]");
  sanitized = sanitized.replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, "[REDACTED_API_KEY]");
  return sanitized;
}

export function hasHistorySecretText(text: string, secretHeader?: string | undefined): boolean {
  return redactHistorySecretText(text, secretHeader) !== text;
}

/**
 * Build a sanitized `function_call` payload for durable pre-dispatch journaling.
 * Never stores authorization credentials or API keys.
 */
export function makeSanitizedPendingFunctionCallPayload(
  call: Pick<ResponseFunctionToolCall, "call_id" | "name" | "arguments"> & {
    readonly id?: string | undefined;
    readonly status?: ResponseFunctionToolCall["status"] | undefined;
  },
  secretHeader?: string | undefined,
): ResponseInputItem {
  const canonicalOrRaw = tryCanonicalizeOpenAIToolArgumentsJson(call.arguments) ?? call.arguments;
  const redacted = redactHistorySecretText(canonicalOrRaw, secretHeader);
  const argumentsRedacted = redacted !== canonicalOrRaw;
  const base = makeFunctionCallHistoryPayload({
    ...(call.id ? { id: call.id } : {}),
    call_id: call.call_id,
    name: call.name,
    arguments: redacted,
    ...(call.status ? { status: call.status } : {}),
  });
  if (!argumentsRedacted) {
    return base;
  }
  return {
    ...base,
    ec_arguments_redacted: true,
  } as unknown as ResponseInputItem;
}

export interface OpenAIUnresolvedToolCall {
  readonly callId: string;
  readonly name: string;
  readonly argumentsPreview: string;
  readonly canonicalArguments: string | null;
  readonly argumentsRedacted: boolean;
  readonly providerTurnId: ProviderTurnId | null;
  readonly runOrdinal: number;
}

/**
 * Collect effectful tool calls that were durably recorded as `interrupted` before dispatch and
 * never settled with a committed `function_call_output`.
 */
export function collectUnresolvedInterruptedToolCalls(
  entries: ReadonlyArray<OpenAIHistoryEntry>,
): Array<OpenAIUnresolvedToolCall> {
  const settledCallIds = new Set<string>();
  for (const entry of entries) {
    if (entry.status === "committed" && entry.itemKind === "function_call_output" && entry.callId) {
      settledCallIds.add(entry.callId);
    }
  }

  const seen = new Set<string>();
  const unresolved: Array<OpenAIUnresolvedToolCall> = [];
  for (const entry of entries) {
    if (entry.status !== "interrupted" || entry.itemKind !== "function_call" || !entry.callId) {
      continue;
    }
    if (settledCallIds.has(entry.callId) || seen.has(entry.callId)) {
      continue;
    }
    seen.add(entry.callId);
    const payloadRecord = entry.payload as unknown as {
      readonly name?: unknown;
      readonly arguments?: unknown;
      readonly ec_arguments_redacted?: unknown;
    };
    const name =
      typeof payloadRecord.name === "string" && payloadRecord.name.trim().length > 0
        ? payloadRecord.name.trim()
        : "unknown_tool";
    const rawArgs = typeof payloadRecord.arguments === "string" ? payloadRecord.arguments : "";
    const redactedArgs = redactHistorySecretText(rawArgs);
    const argumentsRedacted =
      payloadRecord.ec_arguments_redacted === true ||
      redactedArgs !== rawArgs ||
      rawArgs.includes("[REDACTED]") ||
      rawArgs.includes("[REDACTED_API_KEY]");
    const canonicalArguments = argumentsRedacted
      ? null
      : tryCanonicalizeOpenAIToolArgumentsJson(rawArgs);
    const argumentsPreview =
      redactedArgs.length > 240 ? `${redactedArgs.slice(0, 240)}...` : redactedArgs;
    unresolved.push({
      callId: entry.callId,
      name,
      argumentsPreview,
      canonicalArguments,
      argumentsRedacted,
      providerTurnId: entry.providerTurnId,
      runOrdinal: entry.runOrdinal,
    });
  }
  return unresolved;
}

export function makeFunctionCallOutputHistoryPayload(
  callId: string,
  output: string,
): ResponseInputItem {
  return {
    type: "function_call_output",
    call_id: callId,
    output,
  };
}

export function makeReasoningHistoryPayload(
  item: Pick<ResponseReasoningItem, "summary"> & {
    readonly id?: string | undefined;
    readonly encrypted_content?: string | null | undefined;
    readonly status?: ResponseReasoningItem["status"] | undefined;
  },
): ResponseInputItem | null {
  const summary = Array.isArray(item.summary)
    ? item.summary.filter(
        (part): part is { readonly type: "summary_text"; readonly text: string } =>
          typeof part === "object" &&
          part !== null &&
          part.type === "summary_text" &&
          typeof part.text === "string",
      )
    : [];
  const encrypted =
    typeof item.encrypted_content === "string" && item.encrypted_content.length > 0
      ? item.encrypted_content
      : undefined;
  if (summary.length === 0 && encrypted === undefined) {
    return null;
  }
  return {
    type: "reasoning",
    ...(item.id ? { id: item.id } : {}),
    summary: summary.map((part) => ({ type: "summary_text" as const, text: part.text })),
    ...(encrypted !== undefined ? { encrypted_content: encrypted } : {}),
    ...(item.status ? { status: item.status } : {}),
  } as ResponseInputItem;
}

export type OpenAIExtractedOutputItem =
  | {
      readonly itemKind: "reasoning";
      readonly payload: ResponseInputItem;
    }
  | {
      readonly itemKind: "assistant_message";
      readonly payload: ResponseInputItem;
    }
  | {
      readonly itemKind: "function_call";
      readonly callId: string;
      readonly call: ResponseFunctionToolCall;
      readonly payload: ResponseInputItem;
    };

/**
 * Convert completed Responses API output items into stateless replayable records while preserving
 * exact SDK output ordering, assistant message ids/phases/content/annotations, and encrypted reasoning.
 */
export function extractOpenAIReplayableOutputItems(
  outputItems: ReadonlyArray<ResponseOutputItem>,
): {
  readonly orderedItems: ReadonlyArray<OpenAIExtractedOutputItem>;
  readonly functionCalls: ReadonlyArray<ResponseFunctionToolCall>;
} {
  const orderedItems: Array<OpenAIExtractedOutputItem> = [];
  const functionCalls: Array<ResponseFunctionToolCall> = [];

  for (const item of outputItems) {
    if (item.type === "reasoning") {
      const payload = makeReasoningHistoryPayload(item);
      if (payload !== null) {
        orderedItems.push({ itemKind: "reasoning", payload });
      }
      continue;
    }
    if (item.type === "message") {
      const payload = makeAssistantOutputMessageHistoryPayload(item);
      if (payload !== null) {
        orderedItems.push({ itemKind: "assistant_message", payload });
      }
      continue;
    }
    if (item.type === "function_call") {
      functionCalls.push(item);
      orderedItems.push({
        itemKind: "function_call",
        callId: item.call_id,
        call: item,
        payload: makeFunctionCallHistoryPayload(item),
      });
    }
  }

  return { orderedItems, functionCalls };
}

/**
 * Build committed history entries for a completed model step given the settled tool outputs.
 * Keeps exact SDK output order for the settled prefix, drops any unsettled function_call and
 * trailing orphan reasoning items, and appends paired function_call_output entries in call order.
 */
export function selectCommittedStepReplayEntries(input: {
  readonly orderedItems: ReadonlyArray<OpenAIExtractedOutputItem>;
  readonly settledCallOutputs: ReadonlyMap<string, string>;
  readonly providerTurnId: ProviderTurnId | null;
  readonly runOrdinal: number;
  readonly startItemIndex: number;
  readonly createdAtMs: number;
}): Array<OpenAIHistoryEntry> {
  const prefix: Array<OpenAIExtractedOutputItem> = [];
  for (const item of input.orderedItems) {
    if (item.itemKind === "function_call" && !input.settledCallOutputs.has(item.callId)) {
      break;
    }
    prefix.push(item);
  }

  const keptMask = new Array<boolean>(prefix.length).fill(false);
  let hasValidReasoningFollower = false;
  for (let i = prefix.length - 1; i >= 0; i -= 1) {
    const item = prefix[i]!;
    if (item.itemKind === "assistant_message" || item.itemKind === "function_call") {
      keptMask[i] = true;
      hasValidReasoningFollower = true;
    } else if (item.itemKind === "reasoning") {
      if (hasValidReasoningFollower) {
        keptMask[i] = true;
      }
    }
  }

  const entries: Array<OpenAIHistoryEntry> = [];
  const settledCallsInOrder: Array<string> = [];
  let itemIndex = input.startItemIndex;

  for (let i = 0; i < prefix.length; i += 1) {
    if (!keptMask[i]) continue;
    const item = prefix[i]!;
    if (item.itemKind === "function_call") {
      settledCallsInOrder.push(item.callId);
      entries.push({
        providerTurnId: input.providerTurnId,
        runOrdinal: input.runOrdinal,
        itemIndex: itemIndex++,
        itemKind: "function_call",
        callId: item.callId,
        status: "committed",
        payload: item.payload,
        createdAtMs: input.createdAtMs,
      });
    } else {
      entries.push({
        providerTurnId: input.providerTurnId,
        runOrdinal: input.runOrdinal,
        itemIndex: itemIndex++,
        itemKind: item.itemKind,
        callId: null,
        status: "committed",
        payload: item.payload,
        createdAtMs: input.createdAtMs,
      });
    }
  }

  for (const callId of settledCallsInOrder) {
    const output = input.settledCallOutputs.get(callId);
    if (output === undefined) continue;
    entries.push({
      providerTurnId: input.providerTurnId,
      runOrdinal: input.runOrdinal,
      itemIndex: itemIndex++,
      itemKind: "function_call_output",
      callId,
      status: "committed",
      payload: makeFunctionCallOutputHistoryPayload(callId, output),
      createdAtMs: input.createdAtMs,
    });
  }

  return entries;
}

/**
 * Reconstruct stateless Responses API `input` items from committed history, dropping
 * unpaired function_call/function_call_output items and orphan reasoning items.
 */
export function buildOpenAIReplayInput(
  entries: ReadonlyArray<OpenAIHistoryEntry>,
): Array<ResponseInputItem> {
  const committed = entries.filter((entry) => entry.status === "committed");
  const callIdsWithCall = new Set<string>();
  const callIdsWithOutput = new Set<string>();

  for (const entry of committed) {
    if (entry.itemKind === "function_call" && entry.callId) {
      callIdsWithCall.add(entry.callId);
    } else if (entry.itemKind === "function_call_output" && entry.callId) {
      callIdsWithOutput.add(entry.callId);
    }
  }

  const pairedEntries: Array<OpenAIHistoryEntry> = [];
  for (const entry of committed) {
    if (entry.itemKind === "function_call") {
      if (!entry.callId || !callIdsWithOutput.has(entry.callId)) continue;
    } else if (entry.itemKind === "function_call_output") {
      if (!entry.callId || !callIdsWithCall.has(entry.callId)) continue;
    }
    pairedEntries.push(entry);
  }

  const keep = new Array<boolean>(pairedEntries.length).fill(false);
  let followerTurnKey: string | null = null;
  for (let i = pairedEntries.length - 1; i >= 0; i -= 1) {
    const entry = pairedEntries[i]!;
    const turnKey = `${entry.runOrdinal}\0${entry.providerTurnId ?? ""}`;
    if (entry.itemKind === "reasoning") {
      if (followerTurnKey === turnKey) {
        keep[i] = true;
      }
      continue;
    }
    keep[i] = true;
    if (entry.itemKind === "assistant_message" || entry.itemKind === "function_call") {
      followerTurnKey = turnKey;
    } else {
      followerTurnKey = null;
    }
  }

  const replay: Array<ResponseInputItem> = [];
  for (let i = 0; i < pairedEntries.length; i += 1) {
    if (keep[i]) {
      replay.push(pairedEntries[i]!.payload);
    }
  }
  return replay;
}

const scopeStorageKey = (scope: OpenAIHistoryScope): string =>
  `${scope.providerThreadId}\0${scope.providerInstanceId}\0${scope.projectId}\0${scope.threadId}\0${scope.targetKey}`;

export const layerInMemoryOpenAIHistoryStore: Layer.Layer<OpenAIHistoryStore> = Layer.effect(
  OpenAIHistoryStore,
  Effect.gen(function* () {
    const store = yield* Ref.make(new Map<string, ReadonlyArray<OpenAIHistoryEntry>>());

    return OpenAIHistoryStore.of({
      load: Effect.fn("OpenAIHistoryStore.load")(function* (scope) {
        const current = yield* Ref.get(store);
        return [...(current.get(scopeStorageKey(scope)) ?? [])].sort(
          (left, right) => left.runOrdinal - right.runOrdinal || left.itemIndex - right.itemIndex,
        );
      }),
      append: Effect.fn("OpenAIHistoryStore.append")(function* ({ scope, entries }) {
        if (entries.length === 0) return;
        yield* Ref.update(store, (current) => {
          const key = scopeStorageKey(scope);
          const existing = current.get(key) ?? [];
          const next = new Map(current);
          next.set(key, [...existing, ...entries]);
          return next;
        });
      }),
      settlePendingCall: Effect.fn("OpenAIHistoryStore.settlePendingCall")(function* ({
        scope,
        callId,
        committedEntries,
      }) {
        return yield* Ref.modify(store, (current) => {
          const key = scopeStorageKey(scope);
          const existing = current.get(key) ?? [];
          const hasPending = existing.some(
            (entry) => entry.status === "interrupted" && entry.callId === callId,
          );
          if (!hasPending) {
            return [false, current] as const;
          }
          const remaining = existing.filter(
            (entry) => !(entry.status === "interrupted" && entry.callId === callId),
          );
          const next = new Map(current);
          next.set(key, [...remaining, ...committedEntries]);
          return [true, next] as const;
        });
      }),
      clearInterruptedCalls: Effect.fn("OpenAIHistoryStore.clearInterruptedCalls")(function* ({
        scope,
        callIds,
      }) {
        if (callIds.length === 0) return;
        const targetIds = new Set(callIds);
        yield* Ref.update(store, (current) => {
          const key = scopeStorageKey(scope);
          const existing = current.get(key);
          if (!existing) return current;
          const next = new Map(current);
          next.set(
            key,
            existing.filter(
              (entry) =>
                !(
                  entry.status === "interrupted" &&
                  entry.callId !== null &&
                  targetIds.has(entry.callId)
                ),
            ),
          );
          return next;
        });
      }),
      rollback: Effect.fn("OpenAIHistoryStore.rollback")(function* ({
        scope,
        keepThroughRunOrdinal,
        keepThroughProviderTurnId,
      }) {
        const missingTurn = yield* Ref.modify(store, (current) => {
          const key = scopeStorageKey(scope);
          const existing = current.get(key);
          if (keepThroughProviderTurnId !== undefined) {
            const sorted = [...(existing ?? [])].sort(
              (left, right) =>
                left.runOrdinal - right.runOrdinal || left.itemIndex - right.itemIndex,
            );
            let cutoffIndex = -1;
            for (let i = sorted.length - 1; i >= 0; i -= 1) {
              if (sorted[i]!.providerTurnId === keepThroughProviderTurnId) {
                cutoffIndex = i;
                break;
              }
            }
            if (cutoffIndex < 0) {
              return [true, current] as const;
            }
            const next = new Map(current);
            next.set(key, sorted.slice(0, cutoffIndex + 1));
            return [false, next] as const;
          }
          if (!existing) return [false, current] as const;
          const sorted = [...existing].sort(
            (left, right) => left.runOrdinal - right.runOrdinal || left.itemIndex - right.itemIndex,
          );
          const next = new Map(current);
          next.set(
            key,
            sorted.filter((entry) => entry.runOrdinal <= keepThroughRunOrdinal),
          );
          return [false, next] as const;
        });
        if (missingTurn) {
          return yield* new OpenAIHistoryError({
            operation: "rollback",
            detail: `Provider turn "${keepThroughProviderTurnId}" was not found in scoped OpenAI history.`,
          });
        }
      }),
      fork: Effect.fn("OpenAIHistoryStore.fork")(function* ({
        sourceScope,
        targetScope,
        throughRunOrdinal,
        throughProviderTurnId,
        preserveUnresolvedInterruptedCalls,
      }) {
        const preserveUnresolved =
          preserveUnresolvedInterruptedCalls ?? sourceScope.projectId === targetScope.projectId;
        const missingTurn = yield* Ref.modify(store, (current) => {
          const sourceKey = scopeStorageKey(sourceScope);
          const sorted = [...(current.get(sourceKey) ?? [])].sort(
            (left, right) => left.runOrdinal - right.runOrdinal || left.itemIndex - right.itemIndex,
          );
          let sliced: ReadonlyArray<OpenAIHistoryEntry>;
          if (throughProviderTurnId !== undefined) {
            let cutoffIndex = -1;
            for (let i = sorted.length - 1; i >= 0; i -= 1) {
              if (sorted[i]!.providerTurnId === throughProviderTurnId) {
                cutoffIndex = i;
                break;
              }
            }
            if (cutoffIndex < 0) {
              return [true, current] as const;
            }
            sliced = sorted.slice(0, cutoffIndex + 1);
          } else if (throughRunOrdinal !== undefined) {
            sliced = sorted.filter((entry) => entry.runOrdinal <= throughRunOrdinal);
          } else {
            sliced = sorted;
          }
          const settledCallIds = new Set<string>();
          for (const entry of sliced) {
            if (
              entry.status === "committed" &&
              entry.itemKind === "function_call_output" &&
              entry.callId !== null
            ) {
              settledCallIds.add(entry.callId);
            }
          }
          const rebased: Array<OpenAIHistoryEntry> = [];
          for (const entry of sliced) {
            const keepEntry =
              entry.status === "committed" ||
              (preserveUnresolved &&
                entry.status === "interrupted" &&
                entry.itemKind === "function_call" &&
                entry.callId !== null &&
                !settledCallIds.has(entry.callId));
            if (!keepEntry) continue;
            rebased.push({
              ...entry,
              runOrdinal: 0,
              itemIndex: rebased.length,
            });
          }
          const next = new Map(current);
          next.set(scopeStorageKey(targetScope), rebased);
          return [false, next] as const;
        });
        if (missingTurn) {
          return yield* new OpenAIHistoryError({
            operation: "fork",
            detail: `Provider turn "${throughProviderTurnId}" was not found in scoped OpenAI history.`,
          });
        }
      }),
      clear: Effect.fn("OpenAIHistoryStore.clear")(function* (scope) {
        yield* Ref.update(store, (current) => {
          const next = new Map(current);
          next.delete(scopeStorageKey(scope));
          return next;
        });
      }),
    });
  }),
);
