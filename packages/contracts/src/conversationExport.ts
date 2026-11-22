import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import {
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "./baseSchemas.ts";
import { ProviderOptionSelections } from "./model.ts";
import {
  OrchestrationV2Actor,
  OrchestrationV2AppThread,
  OrchestrationV2CreationSource,
  OrchestrationV2IdleCompaction,
  OrchestrationV2LinkedSender,
  OrchestrationV2ProviderTurnTokenUsage,
  OrchestrationV2RemoteTaskChild,
  OrchestrationV2Run,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadScratchpadItem,
  OrchestrationV2TurnItem,
} from "./orchestrationV2.ts";
import { TurnTokenUsage } from "./providerRuntime.ts";

const ConversationExportThreadMetadata = OrchestrationV2AppThread.mapFields(
  Struct.pick([
    "title",
    "createdAt",
    "updatedAt",
    "projectId",
    "worktreePath",
    "branch",
    "providerInstanceId",
    "modelSelection",
    "runtimeMode",
    "interactionMode",
    "lineage",
    "delegatedFrom",
  ]),
);

export type ConversationExportThreadNode = typeof ConversationExportThreadMetadata.Type & {
  readonly threadId: ThreadId;
  readonly projectTitle: string | null;
  readonly workspaceRoot: string | null;
  readonly turns: ReadonlyArray<ConversationExportTurn>;
};

const ConversationExportThreadRef = Schema.suspend(
  (): Schema.Codec<ConversationExportThreadNode, unknown> => ConversationExportThreadNode,
);

export const ConversationExportChild = Schema.Union([
  Schema.Struct({ status: Schema.Literal("exported"), thread: ConversationExportThreadRef }),
  Schema.Struct({ status: Schema.Literal("cycle_detected"), threadId: ThreadId }),
  Schema.Struct({ status: Schema.Literal("not_found"), threadId: ThreadId }),
  Schema.Struct({ status: Schema.Literal("deleted"), threadId: ThreadId }),
  Schema.Struct({ status: Schema.Literal("remote"), remoteChild: OrchestrationV2RemoteTaskChild }),
]);
export type ConversationExportChild = typeof ConversationExportChild.Type;

type CanonicalItemSchema = (typeof OrchestrationV2TurnItem.members)[number];
type CanonicalSubagentSchema = Extract<
  CanonicalItemSchema,
  { readonly Type: { readonly type: "subagent" } }
>;
const canonicalItems = OrchestrationV2TurnItem.members;
const canonicalSubagent = canonicalItems.find(
  (member): member is CanonicalSubagentSchema => member.fields.type.literal === "subagent",
)!;

export const ConversationExportSubagentItem = canonicalSubagent.mapFields((fields) => ({
  ...fields,
  subagent: Schema.optionalKey(OrchestrationV2Subagent),
  childExport: Schema.optionalKey(ConversationExportChild),
}));
export type ConversationExportSubagentItem = typeof ConversationExportSubagentItem.Type;

export const ConversationExportItem = Schema.Union([
  ...canonicalItems.filter(
    (member): member is Exclude<CanonicalItemSchema, CanonicalSubagentSchema> =>
      member !== canonicalSubagent,
  ),
  ConversationExportSubagentItem,
]);
export type ConversationExportItem = typeof ConversationExportItem.Type;

export const ConversationExportTurn = Schema.Struct({
  runId: Schema.optionalKey(Schema.NullOr(RunId)),
  status: Schema.optionalKey(OrchestrationV2Run.fields.status),
  createdBy: Schema.optionalKey(OrchestrationV2Actor),
  creationSource: Schema.optionalKey(OrchestrationV2CreationSource),
  linkedSender: Schema.optionalKey(OrchestrationV2LinkedSender),
  senderThreadId: Schema.optionalKey(ThreadId),
  scheduledTaskId: Schema.optionalKey(ScheduledTaskId),
  idleCompaction: Schema.optionalKey(OrchestrationV2IdleCompaction),
  agentRole: Schema.optionalKey(Schema.NullOr(Schema.String)),
  providerInstanceId: Schema.optionalKey(OrchestrationV2Run.fields.providerInstanceId),
  providerDisplayName: Schema.optionalKey(Schema.NullOr(Schema.String)),
  requestedModel: Schema.optionalKey(Schema.String),
  executedModel: Schema.optionalKey(Schema.NullOr(Schema.String)),
  options: Schema.optionalKey(ProviderOptionSelections),
  requestedAt: Schema.optionalKey(OrchestrationV2Run.fields.requestedAt),
  startedAt: Schema.optionalKey(OrchestrationV2Run.fields.startedAt),
  completedAt: Schema.optionalKey(OrchestrationV2Run.fields.completedAt),
  durationMs: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
  tokenUsage: Schema.optionalKey(OrchestrationV2ProviderTurnTokenUsage),
  turnTokenUsage: Schema.optionalKey(TurnTokenUsage),
  restartContinuationOfRunId: OrchestrationV2Run.fields.restartContinuationOfRunId,
  manualContinuationOfRunId: OrchestrationV2Run.fields.manualContinuationOfRunId,
  usageLimitContinuationOfRunId: OrchestrationV2Run.fields.usageLimitContinuationOfRunId,
  items: Schema.Array(ConversationExportItem),
});
export type ConversationExportTurn = typeof ConversationExportTurn.Type;

export const ConversationExportThreadNode = ConversationExportThreadMetadata.mapFields(
  (fields) => ({
    ...fields,
    threadId: ThreadId,
    projectTitle: Schema.NullOr(Schema.String),
    workspaceRoot: Schema.NullOr(Schema.String),
    turns: Schema.Array(ConversationExportTurn),
  }),
);

export const ConversationExportTeamWorkspace = Schema.Struct({
  checklist: Schema.Array(OrchestrationV2ThreadScratchpadItem),
  notes: Schema.String,
});
export type ConversationExportTeamWorkspace = typeof ConversationExportTeamWorkspace.Type;

export const OrchestrationV2ConversationExport = Schema.toCodecJson(
  Schema.Struct({
    schemaVersion: Schema.Literal(1),
    exportedAt: IsoDateTime,
    environmentId: EnvironmentId,
    thread: ConversationExportThreadNode,
    teamWorkspace: Schema.NullOr(ConversationExportTeamWorkspace),
  }),
);
export type OrchestrationV2ConversationExport = typeof OrchestrationV2ConversationExport.Type;
