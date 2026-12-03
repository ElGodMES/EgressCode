// @effect-diagnostics globalTimers:off -- A receipt expires independently of the MCP request scope.
import { SIM_MEMORY_MAX_IDENTIFIER_LENGTH } from "@egresscode/contracts";
import { Context, Effect } from "effect";
import * as SecureRandom from "effect/crypto/SecureRandom";

export const LESSON_CREATION_RECEIPT = "egresscode/lessonCreationReceipt";
export const LESSON_CREATION_ID = "creationId";

export const LessonCreationReceiptSink = Context.Reference<((receipt: string) => void) | undefined>(
  "eccode/LessonCreationReceiptSink",
  { defaultValue: () => undefined },
);

interface Caller {
  readonly threadId: string;
  readonly providerSessionId: string;
  readonly providerInstanceId: string;
}

interface Pending {
  readonly caller: Caller;
  readonly persist: (model: string, kind: "model" | "requestedModel") => Effect.Effect<void>;
  readonly expiry: ReturnType<typeof setTimeout>;
  turn?: CodexLessonTurn;
}

const pending = new Map<string, Pending>();
const MAX_PENDING_RECEIPTS = 1024;

function sameCaller(a: Caller, b: Caller) {
  return (
    a.threadId === b.threadId &&
    a.providerSessionId === b.providerSessionId &&
    a.providerInstanceId === b.providerInstanceId
  );
}

function record(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

function readReceipt(value: unknown) {
  const result = record(value);
  if (result?.isError === true) return undefined;
  const valueInMeta = record(result?._meta)?.[LESSON_CREATION_RECEIPT];
  return typeof valueInMeta === "string" ? valueInMeta : undefined;
}

function eligibleModel(model: string) {
  const trimmed = model.trim();
  return trimmed.length > 0 &&
    trimmed.length <= SIM_MEMORY_MAX_IDENTIFIER_LENGTH &&
    !/^(?:default|auto|provider-default|<synthetic>)$/i.test(trimmed)
    ? trimmed
    : undefined;
}

const datedClaudeModelId =
  /^(?:(?:[a-z-]+\.)?anthropic\.)?claude-(?:\d+(?:-\d+)*-(?:sonnet|opus|haiku|fable|mythos)|(?:sonnet|opus|haiku|fable|mythos)-\d+(?:-\d+)*)(?:-|@)\d{8}(?:-v\d+(?::\d+)?)?$/;
const datelessClaudeModelId =
  /^(?:(?:[a-z-]+\.)?anthropic\.)?claude-(?:sonnet|opus|haiku|fable|mythos)-(\d+)(?:-(\d+))?(?:-v\d+(?::\d+)?)?$/;

function isConcreteClaudeModelId(model: string) {
  if (datedClaudeModelId.test(model)) return true;
  const version = datelessClaudeModelId.exec(model);
  if (version === null) return false;
  // Anthropic introduced canonical dateless snapshots in 4.6. Earlier dateless IDs can be aliases.
  const major = Number(version[1]);
  return major >= 5 || (major === 4 && Number(version[2]) >= 6);
}

export function stripLessonCreationReceiptMeta(value: unknown): unknown {
  const meta = record(value);
  if (meta === undefined || !Object.hasOwn(meta, LESSON_CREATION_RECEIPT)) return value;
  const { [LESSON_CREATION_RECEIPT]: _receipt, ...rest } = meta;
  return rest;
}

export function stripLessonCreationReceipt(value: unknown): unknown {
  const result = record(value);
  if (result === undefined) return value;
  const meta = stripLessonCreationReceiptMeta(result._meta);
  return meta === result._meta ? value : { ...result, _meta: meta };
}

function discard(receipt: string) {
  const entry = pending.get(receipt);
  if (!entry) return;
  pending.delete(receipt);
  entry.turn?.forget(receipt);
  clearTimeout(entry.expiry);
}

export function issueLessonCreationReceipt(caller: Caller, persist: Pending["persist"]): string {
  if (pending.size >= MAX_PENDING_RECEIPTS) {
    const oldest = pending.keys().next();
    if (!oldest.done) discard(oldest.value);
  }
  const receipt = SecureRandom.uuidV4Unsafe();
  const expiry = setTimeout(() => discard(receipt), 30 * 60_000).unref();
  pending.set(receipt, { caller, persist, expiry });
  return receipt;
}

interface NativeItem {
  readonly type: string;
  readonly server?: string;
  readonly tool?: string;
  readonly status?: string;
  readonly error?: unknown;
  readonly result?: { readonly _meta?: unknown; readonly isError?: boolean } | null;
}

// Only the live native transport feeds this join. Model-visible output is never parsed.
export class CodexLessonTurn {
  private readonly receipts = new Set<string>();
  private completed: boolean | undefined;

  private readonly caller: Caller;
  private readonly threadId: string;
  private readonly turnId: string;
  private readonly requestedModel: string | undefined;

  constructor(caller: Caller, threadId: string, turnId: string, requestedModel: string) {
    this.caller = caller;
    this.threadId = threadId;
    this.turnId = turnId;
    this.requestedModel = eligibleModel(requestedModel);
  }

  forget(receipt: string) {
    this.receipts.delete(receipt);
  }

  private consume(receipt: string) {
    const entry = pending.get(receipt);
    if (entry?.turn !== this || this.completed === undefined) return Effect.void;
    discard(receipt);
    return this.completed && this.requestedModel !== undefined
      ? entry.persist(this.requestedModel, "requestedModel")
      : Effect.void;
  }

  result(threadId: string, turnId: string, item: NativeItem) {
    return Effect.suspend(() => {
      if (
        threadId !== this.threadId ||
        turnId !== this.turnId ||
        item.type !== "mcpToolCall" ||
        item.server !== "eccode" ||
        item.tool !== "ec_lesson_add" ||
        item.status !== "completed" ||
        item.error != null
      )
        return Effect.void;
      const receipt = readReceipt(item.result);
      if (receipt === undefined) return Effect.void;
      const entry = pending.get(receipt);
      if (
        !entry ||
        (entry.turn !== undefined && entry.turn !== this) ||
        !sameCaller(entry.caller, this.caller)
      )
        return Effect.void;
      entry.turn = this;
      this.receipts.add(receipt);
      return this.consume(receipt);
    });
  }

  complete(threadId: string, turnId: string, successful: boolean) {
    return Effect.suspend(() => {
      if (threadId !== this.threadId || turnId !== this.turnId || this.completed !== undefined)
        return Effect.void;
      this.completed = successful;
      return Effect.forEach([...this.receipts], (receipt) => this.consume(receipt), {
        discard: true,
      });
    });
  }
}

export class ClaudeLessonTurn {
  private readonly caller: Caller;
  private readonly sessionId: string;
  private readonly tools = new Map<string, string | null>();

  constructor(caller: Caller, sessionId: string) {
    this.caller = caller;
    this.sessionId = sessionId;
  }

  started(
    sessionId: string,
    parentToolUseId: string | null,
    toolUseId: string,
    name: string,
    model: string,
    replayed: boolean,
  ) {
    if (
      replayed ||
      sessionId !== this.sessionId ||
      parentToolUseId !== null ||
      name !== "mcp__eccode__ec_lesson_add"
    )
      return;
    const executing = eligibleModel(model);
    const previous = this.tools.get(toolUseId);
    if (executing === undefined || !isConcreteClaudeModelId(executing)) {
      if (previous !== undefined) this.tools.set(toolUseId, null);
      return;
    }
    this.tools.set(toolUseId, previous === undefined || previous === executing ? executing : null);
  }

  result(
    sessionId: string | undefined,
    parentToolUseId: string | null,
    toolUseId: string,
    rawResult: unknown,
    replayed: boolean,
  ) {
    return Effect.suspend(() => {
      if (replayed || sessionId !== this.sessionId || parentToolUseId !== null) return Effect.void;
      const model = this.tools.get(toolUseId);
      const receipt = readReceipt(rawResult);
      if (model == null || receipt === undefined) return Effect.void;
      const entry = pending.get(receipt);
      if (!entry || entry.turn !== undefined || !sameCaller(entry.caller, this.caller))
        return Effect.void;
      this.tools.set(toolUseId, null);
      discard(receipt);
      return entry.persist(model, "model");
    });
  }
}
