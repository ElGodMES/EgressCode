import {
  ConversationExportItem,
  ConversationExportThreadNode,
  ConversationExportTurn,
  DEFAULT_AGENT_ROLES,
  isDelegatedAppThread,
  latestProviderTurnForAttempt,
  OrchestrationV2ThreadScratchpadItem,
  PROVIDER_DISPLAY_NAMES,
  ProviderDriverKind,
  ThreadId,
  type ConversationExportChild,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ConversationExport,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
} from "@egresscode/contracts";
import { modelSelectionsEqual } from "@egresscode/shared/model";
import { omitToolOutputImageData } from "@egresscode/shared/toolOutput";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import {
  delegatedRoleFromPrompt,
  findDelegatedRole,
  findLegacyDelegatedRole,
} from "../mcp/delegatedTaskModes.ts";
import { readFullTeamScratchpad } from "../teamScratchpadStore.ts";
import type { OrchestratorV2Error } from "./Orchestrator.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

const CONVERSATION_EXPORT_MAX_BYTES = 64 * 1024 * 1024;

export class ThreadExportTooLargeError extends Schema.TaggedError<
  ThreadExportTooLargeError,
  { readonly brand: unique symbol }
>()("ThreadExportTooLargeError", { threadId: ThreadId }) {
  override get message(): string {
    return "The conversation export exceeds the size limit.";
  }
}

type ExportError =
  | ThreadExportTooLargeError
  | OrchestratorV2Error
  | ProjectionStore.ProjectionStoreV2Error
  | ProjectStore.ProjectStoreV2Error
  | Effect.Error<ReturnType<typeof readFullTeamScratchpad>>;

export class ConversationExportService extends Context.Service<
  ConversationExportService,
  {
    readonly exportThread: (
      threadId: ThreadId,
    ) => Effect.Effect<OrchestrationV2ConversationExport, ExportError>;
    readonly exportThreadStream: (
      threadId: ThreadId,
    ) => Effect.Effect<Stream.Stream<Uint8Array>, ExportError>;
  }
>()("ec/orchestration-v2/ConversationExportService") {}

const EXPORT_STREAM_CHUNK_BYTES = 64 * 1024;
const EXPORT_STRING_SLICE_CHARS = 16 * 1024;
const textEncoder = new TextEncoder();

const encodeThreadNodeHeader = Schema.encodeSync(Schema.toCodecJson(ConversationExportThreadNode));
const encodeTurnHeader = Schema.encodeSync(Schema.toCodecJson(ConversationExportTurn));
const encodeExportItem = Schema.encodeSync(Schema.toCodecJson(ConversationExportItem));
const encodeChecklistItem = Schema.encodeSync(
  Schema.toCodecJson(OrchestrationV2ThreadScratchpadItem),
);

interface ChunkWriter {
  readonly buffer: Uint8Array;
  offset: number;
  readonly chunkBytes: number;
}

function isJsonOmitted(value: unknown): boolean {
  const type = typeof value;
  return type === "undefined" || type === "function" || type === "symbol";
}

function resolveToJson(value: unknown, key: string): unknown {
  if (
    typeof value === "object" &&
    value !== null &&
    "toJSON" in value &&
    typeof value.toJSON === "function"
  ) {
    return value.toJSON(key);
  }
  return value;
}

function* writeText(writer: ChunkWriter, text: string): Generator<Uint8Array> {
  if (text.length === 0) return;
  let remaining = text;
  while (remaining.length > 0) {
    const target = writer.buffer.subarray(writer.offset);
    const { read, written } = textEncoder.encodeInto(remaining, target);
    writer.offset += written;
    if (read < remaining.length) {
      if (writer.offset > 0) {
        yield writer.buffer.slice(0, writer.offset);
        writer.offset = 0;
      } else {
        const codePoint = remaining.codePointAt(0);
        const step = codePoint !== undefined && codePoint > 0xffff ? 2 : 1;
        yield textEncoder.encode(remaining.slice(0, step));
        remaining = remaining.slice(step);
        continue;
      }
      remaining = remaining.slice(read);
    } else {
      if (writer.offset >= writer.chunkBytes) {
        yield writer.buffer.slice(0, writer.offset);
        writer.offset = 0;
      }
      break;
    }
  }
}

function* writeJsonString(
  writer: ChunkWriter,
  value: string,
  sliceChars: number,
): Generator<Uint8Array> {
  if (value.length <= sliceChars) {
    yield* writeText(writer, JSON.stringify(value));
    return;
  }
  yield* writeText(writer, '"');
  let index = 0;
  while (index < value.length) {
    let end = Math.min(index + sliceChars, value.length);
    if (end < value.length) {
      // Keep surrogate pairs intact across slices so lone vs paired escaping matches JSON.stringify.
      const last = value.charCodeAt(end - 1);
      if (last >= 0xd800 && last <= 0xdbff) {
        end -= 1;
      }
    }
    const escaped = JSON.stringify(value.slice(index, end));
    yield* writeText(writer, escaped.slice(1, -1));
    index = end;
  }
  yield* writeText(writer, '"');
}

function* writeResolvedJsonValue(
  writer: ChunkWriter,
  value: unknown,
  sliceChars: number,
): Generator<Uint8Array> {
  if (value === null || isJsonOmitted(value)) {
    yield* writeText(writer, "null");
    return;
  }
  switch (typeof value) {
    case "boolean":
      yield* writeText(writer, value ? "true" : "false");
      return;
    case "number":
      yield* writeText(writer, Number.isFinite(value) ? String(value) : "null");
      return;
    case "string":
      yield* writeJsonString(writer, value, sliceChars);
      return;
    case "bigint":
      throw new TypeError("Cannot serialize a BigInt");
  }
  if (Array.isArray(value)) {
    yield* writeText(writer, "[");
    for (let index = 0; index < value.length; index++) {
      if (index > 0) yield* writeText(writer, ",");
      yield* writeResolvedJsonValue(writer, resolveToJson(value[index], String(index)), sliceChars);
    }
    yield* writeText(writer, "]");
    return;
  }
  yield* writeText(writer, "{");
  const record = value as Record<string, unknown>;
  let wrote = false;
  for (const property of Object.keys(record)) {
    const propertyValue = resolveToJson(record[property], property);
    if (isJsonOmitted(propertyValue)) continue;
    if (wrote) yield* writeText(writer, ",");
    wrote = true;
    yield* writeJsonString(writer, property, sliceChars);
    yield* writeText(writer, ":");
    yield* writeResolvedJsonValue(writer, propertyValue, sliceChars);
  }
  yield* writeText(writer, "}");
}

function* writeObjectProperties(
  writer: ChunkWriter,
  record: Record<string, unknown>,
  sliceChars: number,
  skipKey?: string,
): Generator<Uint8Array, boolean> {
  let wrote = false;
  for (const property of Object.keys(record)) {
    if (property === skipKey) continue;
    const propertyValue = resolveToJson(record[property], property);
    if (isJsonOmitted(propertyValue)) continue;
    if (wrote) yield* writeText(writer, ",");
    wrote = true;
    yield* writeJsonString(writer, property, sliceChars);
    yield* writeText(writer, ":");
    yield* writeResolvedJsonValue(writer, propertyValue, sliceChars);
  }
  return wrote;
}

function* writeTurn(
  writer: ChunkWriter,
  turn: ConversationExportTurn,
  sliceChars: number,
): Generator<Uint8Array> {
  const encoded = encodeTurnHeader({ ...turn, items: [] }) as Record<string, unknown>;
  yield* writeText(writer, "{");
  const wrote = yield* writeObjectProperties(writer, encoded, sliceChars, "items");
  yield* writeText(writer, wrote ? ',"items":[' : '"items":[');
  for (let index = 0; index < turn.items.length; index++) {
    if (index > 0) yield* writeText(writer, ",");
    const item = turn.items[index]!;
    if (item.type === "subagent" && item.childExport?.status === "exported") {
      const { childExport, ...itemWithoutChild } = item;
      const encodedItem = encodeExportItem(itemWithoutChild) as Record<string, unknown>;
      yield* writeText(writer, "{");
      const wroteItem = yield* writeObjectProperties(writer, encodedItem, sliceChars);
      yield* writeText(
        writer,
        wroteItem
          ? ',"childExport":{"status":"exported","thread":'
          : '"childExport":{"status":"exported","thread":',
      );
      yield* writeThreadNode(writer, childExport.thread, sliceChars);
      yield* writeText(writer, "}}");
    } else {
      const encodedItem = encodeExportItem(item);
      yield* writeResolvedJsonValue(writer, resolveToJson(encodedItem, ""), sliceChars);
    }
  }
  yield* writeText(writer, "]}");
}

function* writeThreadNode(
  writer: ChunkWriter,
  node: ConversationExportThreadNode,
  sliceChars: number,
): Generator<Uint8Array> {
  const encoded = encodeThreadNodeHeader({ ...node, turns: [] }) as Record<string, unknown>;
  yield* writeText(writer, "{");
  const wrote = yield* writeObjectProperties(writer, encoded, sliceChars, "turns");
  yield* writeText(writer, wrote ? ',"turns":[' : '"turns":[');
  for (let index = 0; index < node.turns.length; index++) {
    if (index > 0) yield* writeText(writer, ",");
    yield* writeTurn(writer, node.turns[index]!, sliceChars);
  }
  yield* writeText(writer, "]}");
}

function* iterateConversationExportJsonBytes(
  data: OrchestrationV2ConversationExport,
  chunkBytes: number,
  sliceChars: number,
): Generator<Uint8Array> {
  const writer: ChunkWriter = {
    buffer: new Uint8Array(chunkBytes),
    offset: 0,
    chunkBytes,
  };
  yield* writeText(writer, '{"schemaVersion":1,"exportedAt":');
  yield* writeJsonString(writer, data.exportedAt, sliceChars);
  yield* writeText(writer, ',"environmentId":');
  yield* writeJsonString(writer, data.environmentId, sliceChars);
  yield* writeText(writer, ',"thread":');
  yield* writeThreadNode(writer, data.thread, sliceChars);
  yield* writeText(writer, ',"teamWorkspace":');
  if (data.teamWorkspace === null) {
    yield* writeText(writer, "null");
  } else {
    yield* writeText(writer, '{"checklist":[');
    for (let index = 0; index < data.teamWorkspace.checklist.length; index++) {
      if (index > 0) yield* writeText(writer, ",");
      const encodedEntry = encodeChecklistItem(data.teamWorkspace.checklist[index]!);
      yield* writeResolvedJsonValue(writer, resolveToJson(encodedEntry, ""), sliceChars);
    }
    yield* writeText(writer, '],"notes":');
    yield* writeJsonString(writer, data.teamWorkspace.notes, sliceChars);
    yield* writeText(writer, "}");
  }
  yield* writeText(writer, "}");
  if (writer.offset > 0) {
    yield writer.buffer.slice(0, writer.offset);
    writer.offset = 0;
  }
}

export function streamConversationExportJson(
  data: OrchestrationV2ConversationExport,
  options?: {
    readonly chunkBytes?: number;
    readonly stringSliceChars?: number;
  },
): Stream.Stream<Uint8Array> {
  const chunkBytes = Math.max(4, Math.floor(options?.chunkBytes ?? EXPORT_STREAM_CHUNK_BYTES));
  const stringSliceChars = Math.max(
    2,
    Math.floor(options?.stringSliceChars ?? EXPORT_STRING_SLICE_CHARS),
  );
  return Stream.suspend(() => {
    const iterator = iterateConversationExportJsonBytes(data, chunkBytes, stringSliceChars);
    return Stream.unfold(iterator, (current) =>
      Effect.flatMap(Effect.yieldNow, () =>
        Effect.sync(() => {
          const next = current.next();
          return next.done ? undefined : ([next.value, current] as const);
        }),
      ),
    ).pipe(
      Stream.ensuring(
        Effect.sync(() => {
          iterator.return(undefined);
        }),
      ),
    );
  });
}

type SourceRecords = ProjectionStore.ProjectionRecords<
  "runs" | "attempts" | "providerTurns" | "providerThreads" | "subagents" | "messages"
>;

function indexSource(records: SourceRecords, parentTask?: OrchestrationV2Subagent) {
  return {
    thread: records.thread,
    parentTask,
    runs: new Map(records.runs.map((run) => [run.id, run])),
    attempts: new Map(records.attempts.map((attempt) => [attempt.id, attempt])),
    providerTurns: Map.groupBy(records.providerTurns, (turn) => turn.runAttemptId),
    providerThreads: new Map(records.providerThreads.map((thread) => [thread.id, thread])),
    subagents: new Map(records.subagents.map((subagent) => [subagent.id, subagent])),
    messages: new Map(records.messages.map((message) => [message.id, message])),
  };
}

const isProviderDriverKind = Schema.is(ProviderDriverKind);

function resolveAgentRole(
  thread: OrchestrationV2AppThread,
  run: OrchestrationV2Run,
  message: OrchestrationV2ConversationMessage | undefined,
  roleOwner: OrchestrationV2AppThread,
  parentTask: OrchestrationV2Subagent | undefined,
): string | null {
  if (
    !isDelegatedAppThread(thread) &&
    run.delegatedTaskId == null &&
    message?.linkedSender == null &&
    message?.senderThreadId == null
  )
    return null;

  const roles = thread.agentRoles ?? roleOwner.agentRoles ?? DEFAULT_AGENT_ROLES;
  if (parentTask?.assignedRole !== undefined) {
    const assigned = parentTask.assignedRole;
    return (
      findDelegatedRole(roles, assigned)?.label ??
      findDelegatedRole(DEFAULT_AGENT_ROLES, assigned)?.label ??
      (assigned === "general" ? "General" : assigned)
    );
  }
  const title = parentTask?.title ?? thread.title;
  const explicit =
    delegatedRoleFromPrompt(message?.text) ??
    delegatedRoleFromPrompt(parentTask?.prompt) ??
    delegatedRoleFromPrompt(title) ??
    title.trim().toLowerCase();
  const role = findLegacyDelegatedRole(roles, explicit);
  if (role !== undefined) return role.label;

  const matches = Object.entries(roleOwner.agentRoleAssignments ?? {}).filter(([, selection]) =>
    modelSelectionsEqual(selection, run.modelSelection),
  );
  const match = matches.length === 1 ? matches[0] : undefined;
  return roles.find((role) => role.id === match?.[0])?.label ?? null;
}

function turnMetadata(
  run: OrchestrationV2Run,
  source: ReturnType<typeof indexSource>,
  roleOwner: OrchestrationV2AppThread,
): Omit<ConversationExportTurn, "items"> {
  const attempt =
    run.activeAttemptId === null ? undefined : source.attempts.get(run.activeAttemptId);
  const providerTurn = latestProviderTurnForAttempt(
    source.providerTurns.get(run.activeAttemptId) ?? [],
    run.activeAttemptId,
  );
  const providerThreadId = attempt?.providerThreadId ?? run.providerThreadId;
  const driver =
    (providerThreadId === null
      ? undefined
      : source.providerThreads.get(providerThreadId)?.driver) ??
    (isProviderDriverKind(run.providerInstanceId) ? run.providerInstanceId : undefined);
  const message = source.messages.get(run.userMessageId);
  const startedAt = run.startedAt ?? providerTurn?.startedAt ?? run.requestedAt;
  return {
    runId: run.id,
    status: run.status,
    ...(message === undefined
      ? {}
      : {
          createdBy: message.createdBy,
          creationSource: message.creationSource,
          ...(message.linkedSender === undefined ? {} : { linkedSender: message.linkedSender }),
          ...(message.senderThreadId === undefined
            ? {}
            : { senderThreadId: message.senderThreadId }),
          ...(message.scheduledTaskId === undefined
            ? {}
            : { scheduledTaskId: message.scheduledTaskId }),
          ...(message.idleCompaction === undefined
            ? {}
            : { idleCompaction: message.idleCompaction }),
        }),
    agentRole: resolveAgentRole(source.thread, run, message, roleOwner, source.parentTask),
    providerInstanceId: run.providerInstanceId,
    providerDisplayName: driver === undefined ? null : (PROVIDER_DISPLAY_NAMES[driver] ?? null),
    requestedModel: run.modelSelection.model,
    executedModel: providerTurn?.model ?? null,
    ...(run.modelSelection.options === undefined ? {} : { options: run.modelSelection.options }),
    requestedAt: run.requestedAt,
    startedAt,
    completedAt: run.completedAt,
    durationMs:
      run.completedAt === null
        ? null
        : Math.max(0, DateTime.toEpochMillis(run.completedAt) - DateTime.toEpochMillis(startedAt)),
    ...(providerTurn?.tokenUsage === undefined ? {} : { tokenUsage: providerTurn.tokenUsage }),
    ...(providerTurn?.turnTokenUsage === undefined
      ? {}
      : { turnTokenUsage: providerTurn.turnTokenUsage }),
    restartContinuationOfRunId: run.restartContinuationOfRunId,
    manualContinuationOfRunId: run.manualContinuationOfRunId,
    usageLimitContinuationOfRunId: run.usageLimitContinuationOfRunId,
  };
}

function jsonStringUtf8Bytes(value: string): number {
  let bytes = Buffer.byteLength(value, "utf8") + 2;
  const firstEscape = value.search(/[\u0000-\u001f"\\\ud800-\udfff]/);
  if (firstEscape === -1) return bytes;
  for (let index = firstEscape; index < value.length; index++) {
    const unit = value.charCodeAt(index);
    if (unit < 32) {
      bytes += unit === 8 || unit === 9 || unit === 10 || unit === 12 || unit === 13 ? 1 : 5;
    } else if (unit === 34 || unit === 92) {
      bytes += 1;
    } else if (unit >= 0xd800 && unit <= 0xdfff) {
      const next = value.charCodeAt(index + 1);
      if (unit <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
        index++;
      } else {
        // JSON emits six ASCII bytes for a lone surrogate; UTF-8 counts it as three.
        bytes += 3;
      }
    }
  }
  return bytes;
}

function estimateJsonUtf8Bytes(value: unknown, key = ""): number {
  if (DateTime.isDateTime(value)) {
    return jsonStringUtf8Bytes(DateTime.formatIso(value));
  }
  if (
    typeof value === "object" &&
    value !== null &&
    "toJSON" in value &&
    typeof value.toJSON === "function"
  ) {
    value = value.toJSON(key);
  }
  if (value === null) return 4;
  switch (typeof value) {
    case "boolean":
      return value ? 4 : 5;
    case "number":
      return Number.isFinite(value) ? String(value).length : 4;
    case "string":
      return jsonStringUtf8Bytes(value);
    case "undefined":
    case "function":
    case "symbol":
      return 0;
    case "bigint":
      throw new TypeError("Cannot serialize a BigInt");
  }
  if (Array.isArray(value)) {
    let bytes = 2 + Math.max(0, value.length - 1);
    for (let index = 0; index < value.length; index++) {
      bytes += estimateJsonUtf8Bytes(value[index], String(index)) || 4;
    }
    return bytes;
  }
  let bytes = 2;
  const properties = value as Record<string, unknown>;
  for (const property of Object.keys(properties)) {
    const size = estimateJsonUtf8Bytes(properties[property], property);
    if (size === 0) continue;
    bytes += Number(bytes > 2) + jsonStringUtf8Bytes(property) + 1 + size;
  }
  return bytes;
}

interface InFlightExport {
  readonly done: Deferred.Deferred<OrchestrationV2ConversationExport, ExportError>;
  fiber: Fiber.Fiber<void, never> | undefined;
  waiters: number;
  settled: boolean;
}

const make = Effect.gen(function* () {
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
  const projectStore = yield* ProjectStore.ProjectStoreV2;
  const environment = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const scratchpadContext =
    yield* Effect.context<Effect.Services<ReturnType<typeof readFullTeamScratchpad>>>();
  const permits = yield* Semaphore.make(2);
  const inFlight = new Map<ThreadId, InFlightExport>();

  const buildThreadExport = Effect.fn("ConversationExportService.buildThreadExport")(function* (
    threadId: ThreadId,
  ) {
    const environmentId = yield* environment.getEnvironmentId;
    const exportedAt = DateTime.formatIso(yield* DateTime.now);
    const header = { schemaVersion: 1, environmentId, exportedAt } as const;
    let bytes = 0;
    const visited = new Set<ThreadId>();
    const exportedChildThreadIds = new Set<ThreadId>();

    const charge = (value: unknown, adjustment = 0) => {
      bytes += estimateJsonUtf8Bytes(value) + adjustment;
      return bytes > CONVERSATION_EXPORT_MAX_BYTES
        ? Effect.fail(new ThreadExportTooLargeError({ threadId }))
        : Effect.void;
    };

    const assignedParentTaskFor = Effect.fn("ConversationExportService.assignedParentTaskFor")(
      function* (thread: OrchestrationV2AppThread) {
        const parentId = thread.lineage.parentThreadId;
        if (
          thread.lineage.relationshipToParent !== "subagent" ||
          parentId === null ||
          thread.forkedFrom?.type !== "node"
        )
          return undefined;
        const taskId = thread.forkedFrom.nodeId;
        const parent = yield* threadManagement
          .getThreadRecords(parentId, ["subagents"], { subagentIds: [taskId] })
          .pipe(Effect.catchIf(ProjectionStore.isThreadNotFound, () => Effect.succeed(null)));
        return parent?.subagents.find(
          (task) =>
            task.id === taskId &&
            task.childThreadId === thread.id &&
            task.assignedRole !== undefined,
        );
      },
    );

    const exportNode = Effect.fn("ConversationExportService.exportNode")(function* (
      projection: OrchestrationV2ThreadProjection,
      parent?: OrchestrationV2AppThread,
      parentTask?: OrchestrationV2Subagent,
    ): Effect.fn.Return<ConversationExportThreadNode, ExportError> {
      const { thread } = projection;
      const id = thread.id;
      visited.add(id);
      const project = Option.getOrUndefined(
        yield* projectStore.get(thread.projectId, { includeDeleted: true }),
      );
      const turns: Array<ConversationExportTurn> = [];
      const node: ConversationExportThreadNode = {
        threadId: id,
        title: thread.title,
        createdAt: thread.createdAt,
        updatedAt: thread.updatedAt,
        projectId: thread.projectId,
        projectTitle: project?.title ?? null,
        workspaceRoot: project?.workspaceRoot ?? null,
        worktreePath: thread.worktreePath,
        branch: thread.branch,
        providerInstanceId: thread.providerInstanceId,
        modelSelection: thread.modelSelection,
        runtimeMode: thread.runtimeMode,
        interactionMode: thread.interactionMode,
        lineage: thread.lineage,
        delegatedFrom: thread.delegatedFrom,
        turns,
      };
      yield* charge(encodeThreadNodeHeader(node));

      const parentId =
        thread.lineage.relationshipToParent === "subagent" ? thread.lineage.parentThreadId : null;
      const roleOwner =
        thread.agentRoleAssignments != null
          ? thread
          : (parent ??
            (parentId === null ? null : yield* projectionStore.findThread(parentId)) ??
            thread);
      const sources = new Map([
        [id, indexSource(projection, parentTask ?? (yield* assignedParentTaskFor(thread)))],
      ]);
      let current:
        | { sourceId: ThreadId; turn: ConversationExportTurn; items: ConversationExportItem[] }
        | undefined;
      for (const row of projection.visibleTurnItems) {
        const item = row.item;
        const sourceId = row.visibility === "inherited" ? row.sourceThreadId : id;
        let source = sources.get(sourceId);
        if (source === undefined) {
          const records = yield* threadManagement.getThreadRecords(sourceId, [
            "runs",
            "attempts",
            "providerTurns",
            "providerThreads",
            "subagents",
            "messages",
          ]);
          source = indexSource(records, yield* assignedParentTaskFor(records.thread));
          sources.set(sourceId, source);
        }
        if (
          item.runId === null ||
          current?.turn.runId !== item.runId ||
          current.sourceId !== sourceId
        ) {
          const run = item.runId === null ? undefined : source.runs.get(item.runId);
          const items: ConversationExportItem[] = [];
          const turn: ConversationExportTurn = {
            ...(run === undefined
              ? { runId: item.runId }
              : turnMetadata(run, source, sourceId === id ? roleOwner : source.thread)),
            items,
          };
          yield* charge(encodeTurnHeader(turn), Number(turns.length > 0));
          turns.push(turn);
          current = { sourceId, turn, items };
        }

        if (item.type === "subagent") {
          const subagent = source.subagents.get(item.subagentId);
          if (subagent !== undefined) {
            let childExport: ConversationExportChild | undefined;
            const childId = subagent.childThreadId;
            if (childId === null) {
              if (subagent.remoteChild !== undefined) {
                childExport = { status: "remote", remoteChild: subagent.remoteChild };
              }
            } else if (visited.has(childId)) {
              childExport = { status: "cycle_detected", threadId: childId };
            } else if (exportedChildThreadIds.has(childId)) {
              childExport = undefined;
            } else {
              const child = yield* projectionStore.findThread(childId);
              if (child === null) {
                childExport = { status: "not_found", threadId: childId };
              } else if (child.deletedAt !== null) {
                childExport = { status: "deleted", threadId: childId };
              } else {
                const childProjection = yield* threadManagement
                  .getThreadProjection(childId)
                  .pipe(
                    Effect.catchIf(ProjectionStore.isThreadNotFound, () => Effect.succeed(null)),
                  );
                if (childProjection === null) {
                  childExport = { status: "not_found", threadId: childId };
                } else if (childProjection.thread.deletedAt !== null) {
                  childExport = { status: "deleted", threadId: childId };
                } else {
                  exportedChildThreadIds.add(childId);
                  // Charge the encoded wrapper before descending so the limit matches streamed JSON bytes.
                  yield* charge(
                    encodeExportItem({ ...item, subagent }),
                    Number(current.items.length > 0) +
                      ',"childExport":{"status":"exported","thread":}'.length,
                  );
                  const childNode = yield* exportNode(childProjection, source.thread, subagent);
                  current.items.push({
                    ...item,
                    subagent,
                    childExport: { status: "exported", thread: childNode },
                  });
                  continue;
                }
              }
            }
            const enriched = {
              ...item,
              subagent,
              ...(childExport === undefined ? {} : { childExport }),
            };
            yield* charge(encodeExportItem(enriched), Number(current.items.length > 0));
            current.items.push(enriched);
            continue;
          }
        }
        const exportItem =
          item.type === "dynamic_tool" && item.output !== undefined
            ? { ...item, output: omitToolOutputImageData(item.output) }
            : item;
        yield* charge(encodeExportItem(exportItem), Number(current.items.length > 0));
        current.items.push(exportItem);
      }
      visited.delete(id);
      return node;
    });

    yield* charge({ ...header, thread: null, teamWorkspace: null }, -2 * "null".length);
    const projection = yield* threadManagement.getThreadProjection(threadId);
    if (projection.thread.deletedAt !== null) {
      return yield* new ProjectionStore.ProjectionStoreThreadNotFoundError({ threadId });
    }
    const thread = yield* exportNode(projection);
    const { exists, checklist, notes } = yield* readFullTeamScratchpad(threadId).pipe(
      Effect.provideContext(scratchpadContext),
    );
    const teamWorkspace = exists ? { checklist, notes } : null;
    yield* charge(
      teamWorkspace === null
        ? null
        : {
            checklist: teamWorkspace.checklist.map((entry) => encodeChecklistItem(entry)),
            notes: teamWorkspace.notes,
          },
    );
    return { ...header, thread, teamWorkspace };
  });

  const exportThread = Effect.fn("ConversationExportService.exportThread")(function* (
    threadId: ThreadId,
  ) {
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        let entry = inFlight.get(threadId);
        if (entry === undefined) {
          const done = yield* Deferred.make<OrchestrationV2ConversationExport, ExportError>();
          entry = inFlight.get(threadId);
          if (entry === undefined) {
            const created: InFlightExport = {
              done,
              fiber: undefined,
              waiters: 1,
              settled: false,
            };
            inFlight.set(threadId, created);
            // Force inner build interruptibility because forkDetach inherits our uninterruptible mask.
            const runBuild = Effect.uninterruptible(
              Effect.interruptible(permits.withPermits(1)(buildThreadExport(threadId))).pipe(
                Effect.exit,
                Effect.flatMap((exit) =>
                  Effect.sync(() => {
                    created.settled = true;
                    if (inFlight.get(threadId) === created) {
                      inFlight.delete(threadId);
                    }
                    Deferred.doneUnsafe(done, exit);
                  }),
                ),
              ),
            );
            created.fiber = yield* Effect.forkDetach(runBuild);
            entry = created;
          } else {
            entry.waiters += 1;
          }
        } else {
          entry.waiters += 1;
        }

        const active = entry;
        return yield* restore(Deferred.await(active.done)).pipe(
          Effect.onInterrupt(() =>
            Effect.suspend(() => {
              active.waiters -= 1;
              if (active.waiters === 0 && !active.settled) {
                if (inFlight.get(threadId) === active) {
                  inFlight.delete(threadId);
                }
                return active.fiber === undefined ? Effect.void : Fiber.interrupt(active.fiber);
              }
              return Effect.void;
            }),
          ),
        );
      }),
    );
  });

  const exportThreadStream = Effect.fn("ConversationExportService.exportThreadStream")(function* (
    threadId: ThreadId,
  ) {
    const exported = yield* exportThread(threadId);
    return streamConversationExportJson(exported);
  });

  return ConversationExportService.of({ exportThread, exportThreadStream });
});

export const layer = Layer.effect(ConversationExportService, make);
