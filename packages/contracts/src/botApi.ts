import * as Context from "effect/Context";
import * as Schema from "effect/Schema";
import { HttpServerResponse } from "effect/http";
import * as HttpServerRespondable from "effect/http/HttpServerRespondable";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

export const BOT_CREDENTIAL_SUBJECT_PREFIX = "bot-credential:" as const;
export const BOT_TOKEN_PREFIX = "ecbt_" as const;

export const BotCredentialScope = Schema.Literals(["read", "post"]);
export type BotCredentialScope = typeof BotCredentialScope.Type;

export const BotCredentialId = TrimmedNonEmptyString;
export type BotCredentialId = typeof BotCredentialId.Type;

export const BotCredentialRecord = Schema.Struct({
  id: BotCredentialId,
  name: TrimmedNonEmptyString,
  scope: BotCredentialScope,
  digest: TrimmedNonEmptyString,
  createdAt: Schema.DateTimeUtcFromString,
  revokedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
});
export type BotCredentialRecord = typeof BotCredentialRecord.Type;

export const BotCredentialMintRequest = Schema.Struct({
  name: TrimmedNonEmptyString,
  scope: BotCredentialScope,
});
export type BotCredentialMintRequest = typeof BotCredentialMintRequest.Type;

export const BotCredentialMintResult = Schema.Struct({
  id: BotCredentialId,
  name: TrimmedNonEmptyString,
  scope: BotCredentialScope,
  token: TrimmedNonEmptyString,
  createdAt: Schema.DateTimeUtcFromString,
});
export type BotCredentialMintResult = typeof BotCredentialMintResult.Type;

export const BotCredentialRevokeRequest = Schema.Struct({
  id: BotCredentialId,
});
export type BotCredentialRevokeRequest = typeof BotCredentialRevokeRequest.Type;

export const BotCredentialRevokeResult = Schema.Struct({
  revoked: Schema.Boolean,
});
export type BotCredentialRevokeResult = typeof BotCredentialRevokeResult.Type;

export const BotCredentialListEntry = Schema.Struct({
  id: BotCredentialId,
  name: TrimmedNonEmptyString,
  scope: BotCredentialScope,
  createdAt: Schema.DateTimeUtcFromString,
  revokedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
});
export type BotCredentialListEntry = typeof BotCredentialListEntry.Type;

export const BotCredentialListResult = Schema.Struct({
  credentials: Schema.Array(BotCredentialListEntry),
});
export type BotCredentialListResult = typeof BotCredentialListResult.Type;

export const BotMessagePostRequest = Schema.Struct({
  text: Schema.String,
  sendWithoutTeam: Schema.optional(Schema.Boolean),
});
export type BotMessagePostRequest = typeof BotMessagePostRequest.Type;

export const BotMessagePostResult = Schema.Struct({
  messageId: TrimmedNonEmptyString,
});
export type BotMessagePostResult = typeof BotMessagePostResult.Type;

export const BotThreadWaitRequest = Schema.Struct({
  timeoutMs: Schema.Number,
});
export type BotThreadWaitRequest = typeof BotThreadWaitRequest.Type;

export const BotThreadListEntry = Schema.Struct({
  id: TrimmedNonEmptyString,
  title: Schema.String,
  status: TrimmedNonEmptyString,
  updatedAt: TrimmedNonEmptyString,
});
export type BotThreadListEntry = typeof BotThreadListEntry.Type;

export const BotThreadListResult = Schema.Struct({
  threads: Schema.Array(BotThreadListEntry),
});
export type BotThreadListResult = typeof BotThreadListResult.Type;

export const BotProjectListEntry = Schema.Struct({
  id: TrimmedNonEmptyString,
  title: Schema.String,
  workspaceRoot: TrimmedNonEmptyString,
});
export type BotProjectListEntry = typeof BotProjectListEntry.Type;

export const BotProjectListResult = Schema.Struct({
  projects: Schema.Array(BotProjectListEntry),
});
export type BotProjectListResult = typeof BotProjectListResult.Type;

export const BotThreadMessage = Schema.Struct({
  id: TrimmedNonEmptyString,
  role: Schema.Literals(["user", "assistant", "system"]),
  text: Schema.String,
  createdAt: TrimmedNonEmptyString,
});
export type BotThreadMessage = typeof BotThreadMessage.Type;

export const BotThreadSubagent = Schema.Struct({
  id: TrimmedNonEmptyString,
  status: TrimmedNonEmptyString,
});
export type BotThreadSubagent = typeof BotThreadSubagent.Type;

export const BotThreadChecklistItem = Schema.Struct({
  id: TrimmedNonEmptyString,
  text: TrimmedNonEmptyString,
  status: Schema.Literals(["pending", "running", "completed"]),
});
export type BotThreadChecklistItem = typeof BotThreadChecklistItem.Type;

export const BotUsageQuotaWindow = Schema.Struct({
  id: TrimmedNonEmptyString,
  kind: Schema.Literals(["session", "weekly", "monthly", "other"]),
  label: TrimmedNonEmptyString,
  instanceId: TrimmedNonEmptyString,
  provider: TrimmedNonEmptyString,
  usedPercent: Schema.Number,
  remainingPercent: Schema.Number,
  resetsAt: Schema.NullOr(TrimmedNonEmptyString),
  windowDurationMins: Schema.optional(Schema.NullOr(Schema.Number)),
});
export type BotUsageQuotaWindow = typeof BotUsageQuotaWindow.Type;

export const BotUsageTotals = Schema.Struct({
  window: Schema.Literal("today_et"),
  sinceDay: TrimmedNonEmptyString,
  untilDay: TrimmedNonEmptyString,
  calls: Schema.Number,
  inputTokens: Schema.Number,
  outputTokens: Schema.Number,
  totalTokens: Schema.Number,
  costUsd: Schema.Number,
});
export type BotUsageTotals = typeof BotUsageTotals.Type;

export const BotTeamRoleEntry = Schema.Struct({
  roleId: TrimmedNonEmptyString,
  roleLabel: TrimmedNonEmptyString,
  instanceId: TrimmedNonEmptyString,
  driver: TrimmedNonEmptyString,
  model: TrimmedNonEmptyString,
  available: Schema.Boolean,
});
export type BotTeamRoleEntry = typeof BotTeamRoleEntry.Type;

export const BotTeamUsage = Schema.Struct({
  tracked: Schema.Boolean,
  totals: Schema.NullOr(BotUsageTotals),
  quota: Schema.Struct({
    checkedAt: Schema.NullOr(TrimmedNonEmptyString),
    windows: Schema.Array(BotUsageQuotaWindow),
    unavailableReason: Schema.NullOr(TrimmedNonEmptyString),
  }),
});
export type BotTeamUsage = typeof BotTeamUsage.Type;

export const BotTeamEntry = Schema.Struct({
  id: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  isDefault: Schema.Boolean,
  available: Schema.Boolean,
  orchestrator: Schema.NullOr(
    Schema.Struct({
      instanceId: TrimmedNonEmptyString,
      driver: TrimmedNonEmptyString,
      displayName: TrimmedNonEmptyString,
      model: TrimmedNonEmptyString,
      available: Schema.Boolean,
    }),
  ),
  roles: Schema.Array(BotTeamRoleEntry),
  usage: BotTeamUsage,
});
export type BotTeamEntry = typeof BotTeamEntry.Type;

export const BotModelEntry = Schema.Struct({
  instanceId: TrimmedNonEmptyString,
  driver: TrimmedNonEmptyString,
  displayName: TrimmedNonEmptyString,
  model: TrimmedNonEmptyString,
  name: Schema.String,
  isDefault: Schema.Boolean,
  available: Schema.Boolean,
  usage: BotTeamUsage,
});
export type BotModelEntry = typeof BotModelEntry.Type;

export const BotTeamListResult = Schema.Struct({
  defaultTeamId: Schema.NullOr(TrimmedNonEmptyString),
  defaultTeamLabel: Schema.NullOr(TrimmedNonEmptyString),
  teams: Schema.Array(BotTeamEntry),
  models: Schema.Array(BotModelEntry),
});
export type BotTeamListResult = typeof BotTeamListResult.Type;

export const BotThreadTeamInfo = Schema.Struct({
  id: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  isDefault: Schema.Boolean,
  orchestrator: Schema.NullOr(
    Schema.Struct({
      instanceId: TrimmedNonEmptyString,
      model: TrimmedNonEmptyString,
    }),
  ),
});
export type BotThreadTeamInfo = typeof BotThreadTeamInfo.Type;

export const BotThreadChecklist = Schema.Struct({
  items: Schema.Array(BotThreadChecklistItem),
});
export type BotThreadChecklist = typeof BotThreadChecklist.Type;

export const BotThreadReadResult = Schema.Struct({
  id: TrimmedNonEmptyString,
  title: Schema.String,
  status: TrimmedNonEmptyString,
  updatedAt: TrimmedNonEmptyString,
  team: Schema.optional(Schema.NullOr(BotThreadTeamInfo)),
  messages: Schema.Array(BotThreadMessage),
  subagents: Schema.Array(BotThreadSubagent),
  checklist: BotThreadChecklist,
  nextCursor: Schema.NullOr(TrimmedNonEmptyString),
});
export type BotThreadReadResult = typeof BotThreadReadResult.Type;

export const BotThreadReadQuery = Schema.Struct({
  cursor: Schema.optional(Schema.String),
  limit: Schema.optional(Schema.Number),
});
export type BotThreadReadQuery = typeof BotThreadReadQuery.Type;

export const BotThreadWaitResult = Schema.Struct({
  message: Schema.NullOr(BotThreadMessage),
  timedOut: Schema.Boolean,
});
export type BotThreadWaitResult = typeof BotThreadWaitResult.Type;

export class BotNotImplementedResult extends Schema.Class<BotNotImplementedResult>(
  "BotNotImplementedResult",
)(
  {
    code: Schema.Literal("not_implemented"),
    traceId: TrimmedNonEmptyString,
  },
  { httpApiStatus: 501 },
) {
  [HttpServerRespondable.symbol]() {
    return HttpServerResponse.json({ code: this.code, traceId: this.traceId }, { status: 501 });
  }
}

export class EnvironmentBotPeerRefusedError extends Schema.TaggedError<EnvironmentBotPeerRefusedError>()(
  "EnvironmentBotPeerRefusedError",
  {
    code: Schema.Literal("peer_refused"),
    traceId: TrimmedNonEmptyString,
  },
  { httpApiStatus: 403 },
) {
  [HttpServerRespondable.symbol]() {
    return HttpServerResponse.json({ code: this.code, traceId: this.traceId }, { status: 403 });
  }
}

export function isBotCredentialSubject(subject: string): boolean {
  return subject.startsWith(BOT_CREDENTIAL_SUBJECT_PREFIX);
}

export const BOT_FORBIDDEN_DISPATCH_COMMAND_TYPES = [
  "thread.stop",
  "thread.create",
  "thread.delete",
  "runtime-request.respond",
  "run.interrupt",
  "subagent.stop",
] as const satisfies ReadonlyArray<string>;

export type BotForbiddenDispatchCommandType = (typeof BOT_FORBIDDEN_DISPATCH_COMMAND_TYPES)[number];

export function isBotForbiddenDispatchCommandType(
  type: string,
): type is BotForbiddenDispatchCommandType {
  return (BOT_FORBIDDEN_DISPATCH_COMMAND_TYPES as ReadonlyArray<string>).includes(type);
}

export const BotThreadCreateRequest = Schema.Struct({
  projectId: Schema.optional(TrimmedNonEmptyString),
  title: Schema.optional(TrimmedNonEmptyString),
  message: TrimmedNonEmptyString,
  commandId: Schema.optional(TrimmedNonEmptyString),
  sendWithoutTeam: Schema.optional(Schema.Boolean),
  team: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
});
export type BotThreadCreateRequest = typeof BotThreadCreateRequest.Type;

export const BotThreadCreateResult = Schema.Struct({
  threadId: TrimmedNonEmptyString,
  team: Schema.optional(Schema.NullOr(BotThreadTeamInfo)),
});
export type BotThreadCreateResult = typeof BotThreadCreateResult.Type;

export interface EnvironmentBotPrincipalShape {
  readonly credentialId: BotCredentialId;
  readonly name: string;
  readonly scope: BotCredentialScope;
}

export class EnvironmentBotAuthenticatedPrincipal extends Context.Service<
  EnvironmentBotAuthenticatedPrincipal,
  EnvironmentBotPrincipalShape
>()("@egresscode/contracts/botApi/EnvironmentBotAuthenticatedPrincipal") {}
