import {
  ChecklistItemStatus,
  LessonDistillationStatus,
  MAX_VERIFICATION_EVIDENCE_PER_ITEM,
  NodeId,
  OrchestrationV2ScratchpadEntry,
  OrchestrationV2ThreadScratchpadItem,
  OrchestratorMcpFailure,
  ScratchpadEntryKind,
  ScratchpadScope,
  ThreadId,
  VerificationEvidence,
} from "@egresscode/contracts";
import {
  DEFAULT_SCRATCHPAD_READ_MAX_BYTES,
  MAX_TEAM_SCRATCHPAD_FILE_BYTES,
  MAX_THREAD_SCRATCHPAD_WS_LIMIT,
} from "@egresscode/shared/scratchpad";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import * as Struct from "effect/Struct";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ServerConfig from "../../../config.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import { UnadvertisedAliases } from "../../advertisedJsonSchema.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  ServerConfig.ServerConfig,
  FileSystem.FileSystem,
  Path.Path,
];

const ChecklistMetadataText = Schema.String.check(Schema.isMaxLength(1_000));
const ChecklistVerifyCmdText = Schema.String.check(Schema.isMaxLength(2_000));
const ChecklistAcceptanceCriteriaText = Schema.String.check(Schema.isMaxLength(4_000));
const ChecklistMetadataParams = {
  root: Schema.optional(ChecklistMetadataText),
  files: Schema.optional(Schema.Array(ChecklistMetadataText).check(Schema.isMaxLength(100))),
  dependsOn: Schema.optional(
    Schema.Array(Schema.String.check(Schema.isMaxLength(64))).check(Schema.isMaxLength(100)),
  ),
  parentId: Schema.optional(Schema.String.check(Schema.isMaxLength(64))),
  discoveredFromId: Schema.optional(Schema.String.check(Schema.isMaxLength(64))),
  blockedReason: Schema.optional(ChecklistMetadataText),
  failureReason: Schema.optional(ChecklistMetadataText),
  verifyCmd: Schema.optional(ChecklistVerifyCmdText),
  acceptanceCriteria: Schema.optional(ChecklistAcceptanceCriteriaText),
  baseSha: Schema.optional(Schema.String.check(Schema.isMaxLength(128))),
  verificationEvidence: Schema.optional(
    Schema.Array(VerificationEvidence.mapFields(Struct.omit(["candidateReceiptId"])))
      .check(Schema.isMaxLength(MAX_VERIFICATION_EVIDENCE_PER_ITEM))
      .annotate({ identifier: "Evidence" }),
  ),
  lessonDistillationStatus: Schema.optional(LessonDistillationStatus),
  distilledLessonId: Schema.optional(Schema.String.check(Schema.isMaxLength(64))),
};

const ChecklistItemInputSchema = Schema.Struct({
  ...ChecklistMetadataParams,
  id: Schema.optional(Schema.String),
  text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)),
  status: Schema.optional(ChecklistItemStatus),
  owner: Schema.optional(Schema.String.check(Schema.isMaxLength(48))),
});

const ExpectedRevisionParam = Schema.optional(Schema.String.check(Schema.isMaxLength(64)));

const ItemSummary = Schema.Struct({
  id: Schema.String,
  status: ChecklistItemStatus,
  text: Schema.String,
  owner: Schema.optionalKey(Schema.String),
});

export const ScratchpadItemContext = Schema.Struct({
  item: ItemSummary,
  dependencies: Schema.Array(ItemSummary),
  threads: Schema.Array(
    Schema.Struct({
      checklistItemId: Schema.String,
      taskId: NodeId,
      threadId: ThreadId,
      link: Schema.String,
      entryId: Schema.optionalKey(Schema.String),
      role: Schema.optionalKey(Schema.String),
    }),
  ),
  truncated: Schema.optionalKey(Schema.Boolean),
});

export const ScratchpadToolkit = Toolkit.make(
  Tool.make("ec_scratchpad", {
    description: "Notes + threads.",
    parameters: Schema.Struct({
      action: Schema.Literals(["read", "append", "write", "clear"]),
      note: Schema.optional(
        Schema.String.check(Schema.isMaxLength(MAX_TEAM_SCRATCHPAD_FILE_BYTES)),
      ),
      author: Schema.optional(Schema.String.check(Schema.isMaxLength(64))),
      heading: Schema.optional(Schema.String.check(Schema.isMaxLength(160))),
      expectedRevision: ExpectedRevisionParam,
      limit: Schema.optional(
        Schema.Int.check(
          Schema.isGreaterThanOrEqualTo(1),
          Schema.isLessThanOrEqualTo(MAX_THREAD_SCRATCHPAD_WS_LIMIT),
        ),
      ),
      tail: Schema.optional(
        Schema.Int.check(
          Schema.isGreaterThanOrEqualTo(1),
          Schema.isLessThanOrEqualTo(MAX_THREAD_SCRATCHPAD_WS_LIMIT),
        ),
      ),
      since: Schema.optional(Schema.String.check(Schema.isMaxLength(64))),
      maxBytes: Schema.optional(
        Schema.Int.check(
          Schema.isGreaterThanOrEqualTo(1),
          Schema.isLessThanOrEqualTo(DEFAULT_SCRATCHPAD_READ_MAX_BYTES),
        ),
      ),
      id: Schema.optional(Schema.String.check(Schema.isMaxLength(128))),
      checklistItemId: Schema.optional(Schema.String.check(Schema.isMaxLength(64))),
      kind: Schema.optional(ScratchpadEntryKind),
      scope: Schema.optional(ScratchpadScope),
      verified: Schema.optional(Schema.Boolean),
      confidence: Schema.optional(
        Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(1)),
      ),
      root: Schema.optional(ChecklistMetadataText),
      files: Schema.optional(Schema.Array(ChecklistMetadataText).check(Schema.isMaxLength(100))),
      tags: Schema.optional(
        Schema.Array(Schema.String.check(Schema.isMaxLength(64))).check(Schema.isMaxLength(32)),
      ),
      supersedesId: Schema.optional(Schema.String.check(Schema.isMaxLength(128))),
      ttlMinutes: Schema.optional(
        Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(43_200)),
      ),
      expiresAt: Schema.optional(Schema.String.check(Schema.isMaxLength(64))),
      query: Schema.optional(Schema.String.check(Schema.isMaxLength(500))),
      verifiedOnly: Schema.optional(Schema.Boolean),
      includeStale: Schema.optional(Schema.Boolean),
      excludeHypotheses: Schema.optional(Schema.Boolean),
      force: Schema.optional(Schema.Boolean),
    }),
    success: Schema.Struct({
      byteLength: Schema.Int,
      revision: Schema.String,
      exists: Schema.optional(Schema.Boolean),
      notes: Schema.optional(Schema.String),
      unchanged: Schema.optional(Schema.Boolean),
      note: Schema.optional(Schema.String),
      truncated: Schema.optional(Schema.Boolean),
      entryId: Schema.optional(Schema.String),
      deduplicated: Schema.optional(Schema.Boolean),
      version: Schema.optional(Schema.Int),
      entries: Schema.optional(Schema.Array(OrchestrationV2ScratchpadEntry)),
      context: Schema.optionalKey(ScratchpadItemContext),
    }),
    failure: OrchestratorMcpFailure,
    dependencies,
  })
    .annotate(Tool.Title, "Manage workspace scratchpad")
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, false)
    .annotate(Tool.OpenWorld, false)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
  Tool.make("ec_checklist", {
    description:
      "add_item(text); add(text/items[].text). Lead extend_cap(item, reason, rounds; default 12 reviews/8 fixes); 1st: exhaustion/progress; awaiting_user: wait.",
    parameters: Schema.Struct({
      ...ChecklistMetadataParams,
      action: Schema.Literals([
        "read",
        "add_item",
        "update_item",
        "remove_item",
        "reassign_item",
        "extend_cap",
        "set",
        "add",
        "update",
        "clear",
      ]),
      items: Schema.optional(Schema.Array(ChecklistItemInputSchema).check(Schema.isMaxLength(100))),
      id: Schema.optional(Schema.String.check(Schema.isMaxLength(64))),
      text: Schema.optional(Schema.String.check(Schema.isMaxLength(500))),
      status: Schema.optional(ChecklistItemStatus),
      owner: Schema.optional(Schema.String.check(Schema.isMaxLength(48))),
      onlyCompleted: Schema.optional(Schema.Boolean),
      offset: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
      limit: Schema.optional(
        Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(100)),
      ),
      enforceEvidenceGate: Schema.optional(Schema.Boolean),
      requireVerificationEvidence: Schema.optional(Schema.Boolean),
      reason: Schema.optional(ChecklistMetadataText),
      checklistItemId: Schema.optional(Schema.String.check(Schema.isMaxLength(64))),
      additionalReviewRounds: Schema.optional(
        Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(100)),
      ),
      additionalFixRounds: Schema.optional(
        Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(6)),
      ),
      expectedRevision: ExpectedRevisionParam,
    }).pipe((parameters) =>
      Schema.StructWithRest(
        Schema.Struct({
          ...parameters.fields,
          title: Schema.optional(Schema.String.check(Schema.isMaxLength(500))),
        }),
        [Schema.Record(Schema.String, Schema.Unknown)],
      )
        .check(
          Schema.makeFilter((input) => {
            if (input.action === "extend_cap") {
              const key = Object.keys(input).find((key) => !Object.hasOwn(parameters.fields, key));
              if (key !== undefined) return { path: [key], issue: "Unknown cap extension field." };
              return;
            }
            if (input.action !== "add" && input.title !== undefined) {
              return {
                path: ["title"],
                issue: "'title' is only supported when action is 'add'.",
              };
            }
          }),
        )
        .pipe(
          Schema.decodeTo(
            parameters,
            SchemaTransformation.transform({
              decode: ({ title, ...rest }) => ({
                ...rest,
                ...(rest.text === undefined && title !== undefined ? { text: title } : {}),
              }),
              encode: (input) => input,
            }),
          ),
        ),
    ),
    success: Schema.Struct({
      extension: Schema.optionalKey(Schema.Literals(["awaiting_user", "granted"])),
      revision: Schema.String,
      items: Schema.Array(OrchestrationV2ThreadScratchpadItem),
      truncated: Schema.optionalKey(Schema.Boolean),
      totalItems: Schema.optionalKey(Schema.Int),
      omittedItemIds: Schema.optionalKey(Schema.Array(Schema.String)),
      detailTotal: Schema.optionalKey(Schema.Int),
      nextDetailOffset: Schema.optionalKey(Schema.Int),
      note: Schema.optionalKey(Schema.String),
    }),
    failure: OrchestratorMcpFailure,
    dependencies,
  })
    .annotate(UnadvertisedAliases, new Set(["title"]))
    .annotate(Tool.Title, "Manage workspace checklist")
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, false)
    .annotate(Tool.OpenWorld, false)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
);
