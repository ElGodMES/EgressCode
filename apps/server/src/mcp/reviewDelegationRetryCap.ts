import type { NodeId } from "@egresscode/contracts";

import {
  delegatedRoleFromPrompt,
  PREINJECTED_ROOT_CONTEXT_GUIDANCE,
  PREINJECTED_STANDING_CHILD_PREAMBLE,
  STANDING_CHILD_PREAMBLE,
} from "./delegatedTaskModes.ts";

export const MAX_CONSECUTIVE_FAILED_REVIEW_DELEGATIONS = 2;

const TEAM_REVIEW_HEADER_PATTERN = /^(?:Brief\s*:\s*)?Team\s+(?:Reviewer|Review|Audit)\b/i;
const BRACKET_REVIEW_HEADER_PATTERN = /^(?:Brief\s*:\s*)?\[(?:Reviewer|Review|Audit)\]/i;
const COLON_REVIEW_HEADER_PATTERN = /^(?:Brief\s*:\s*)?(?:Reviewer|Review|Audit)\s*:/i;
const DASH_REVIEW_HEADER_PATTERN = /^(?:Brief\s*:\s*)?(?:Reviewer|Review|Audit)\s+[—-]\s+/i;
const EXACT_REVIEW_TITLE_PATTERN = /^(?:Reviewer|Review|Audit)$/i;
const REVIEWER_PREFIX_TITLE_PATTERN = /^Reviewer\s+/i;

const FRAMED_HANDOFF_OPEN = /^<handoff_context chars="(\d+)">\r?\n/;
const FRAMED_RECOVERY_OPEN = /^<recovery_context chars="(\d+)">\r?\n/;
const UNFRAMED_HANDOFF_BLOCK = /^<handoff_context>\r?\n[\s\S]*?\r?\n<\/handoff_context>/;
const UNFRAMED_RECOVERY_BLOCK = /^<recovery_context>\r?\n[\s\S]*?\r?\n<\/recovery_context>/;
const PREINJECTED_CONTEXT_BLOCK =
  /^<preinjected_workspace_context\b[\s\S]*?<\/preinjected_workspace_context>/;

export interface ReviewDelegationClassificationSubagent {
  readonly id: NodeId;
  readonly prompt?: string | null | undefined;
  readonly title?: string | null | undefined;
  readonly resumedFromTaskId?: NodeId | null | undefined;
  readonly ownerRole?: string | null | undefined;
}

export interface ReviewDelegationAttemptRecord {
  readonly kind: "projected" | "pre_dispatch";
  readonly outcome: "completed" | "failed" | "cancelled" | "active";
  readonly timestampMs: number;
  readonly sequence?: number | undefined;
  readonly projectionIndex?: number | undefined;
  readonly taskId?: NodeId | undefined;
  readonly title?: string | null | undefined;
  readonly failureDetail?: string | null | undefined;
}

interface ReviewDelegationFailureEntry {
  readonly kind: "projected" | "pre_dispatch";
  readonly taskId?: NodeId | undefined;
  readonly title?: string | null | undefined;
  readonly detail: string;
}

interface ReviewDelegationRetryStreak {
  readonly consecutiveFailures: number;
  readonly failures: ReadonlyArray<ReviewDelegationFailureEntry>;
}

function normalizeRoleToken(role: string | null | undefined): string | undefined {
  const trimmed = role?.trim().toLowerCase();
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined;
}

function isReviewRoleToken(role: string | null | undefined): boolean {
  const normalized = normalizeRoleToken(role);
  return normalized === "review" || normalized === "reviewer" || normalized === "audit";
}

function isExplicitNonGeneralRole(role: string | null | undefined): boolean {
  const normalized = normalizeRoleToken(role);
  return normalized !== undefined && normalized !== "general";
}

function stripFramedTag(text: string, openPattern: RegExp, closingTag: string): string | undefined {
  const match = openPattern.exec(text);
  if (match === null) return undefined;
  const end = match[0].length + Number(match[1]);
  if (text.startsWith(`\n${closingTag}`, end)) {
    return text.slice(end + closingTag.length + 1).trimStart();
  }
  if (text.startsWith(`\r\n${closingTag}`, end)) {
    return text.slice(end + closingTag.length + 2).trimStart();
  }
  return "";
}

function stripDelegatedTaskBoilerplate(message: string | null | undefined): string {
  if (!message) return "";
  let rest = message.trimStart();
  for (;;) {
    const before = rest;
    if (/^Ultrathink:\r?\n/i.test(rest)) {
      rest = rest.replace(/^Ultrathink:\r?\n/i, "").trimStart();
    }
    if (rest.startsWith(STANDING_CHILD_PREAMBLE)) {
      rest = rest.slice(STANDING_CHILD_PREAMBLE.length).trimStart();
    }
    if (rest.startsWith(PREINJECTED_STANDING_CHILD_PREAMBLE)) {
      rest = rest.slice(PREINJECTED_STANDING_CHILD_PREAMBLE.length).trimStart();
    }
    if (rest.startsWith(PREINJECTED_ROOT_CONTEXT_GUIDANCE)) {
      rest = rest.slice(PREINJECTED_ROOT_CONTEXT_GUIDANCE.length).trimStart();
    }
    if (PREINJECTED_CONTEXT_BLOCK.test(rest)) {
      rest = rest.replace(PREINJECTED_CONTEXT_BLOCK, "").trimStart();
    }
    const strippedHandoff = stripFramedTag(rest, FRAMED_HANDOFF_OPEN, "</handoff_context>");
    if (strippedHandoff !== undefined) {
      rest = strippedHandoff;
    } else if (UNFRAMED_HANDOFF_BLOCK.test(rest)) {
      rest = rest.replace(UNFRAMED_HANDOFF_BLOCK, "").trimStart();
    }
    const strippedRecovery = stripFramedTag(rest, FRAMED_RECOVERY_OPEN, "</recovery_context>");
    if (strippedRecovery !== undefined) {
      rest = strippedRecovery;
    } else if (UNFRAMED_RECOVERY_BLOCK.test(rest)) {
      rest = rest.replace(UNFRAMED_RECOVERY_BLOCK, "").trimStart();
    }
    if (rest === before) break;
  }
  return rest;
}

function firstNonEmptyLine(text: string | null | undefined): string | undefined {
  if (!text) return undefined;
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
}

function hasAnchoredReviewHeader(line: string): boolean {
  return (
    TEAM_REVIEW_HEADER_PATTERN.test(line) ||
    BRACKET_REVIEW_HEADER_PATTERN.test(line) ||
    COLON_REVIEW_HEADER_PATTERN.test(line) ||
    DASH_REVIEW_HEADER_PATTERN.test(line)
  );
}

function isDirectReviewOrAuditDelegation(input: {
  readonly role?: string | null | undefined;
  readonly ownerRole?: string | null | undefined;
  readonly task?: string | null | undefined;
  readonly title?: string | null | undefined;
}): boolean {
  if (isExplicitNonGeneralRole(input.role)) {
    return isReviewRoleToken(input.role);
  }
  if (isExplicitNonGeneralRole(input.ownerRole)) {
    return isReviewRoleToken(input.ownerRole);
  }
  const promptRole = delegatedRoleFromPrompt(input.task);
  if (isExplicitNonGeneralRole(promptRole)) {
    return isReviewRoleToken(promptRole);
  }
  const titleLine = firstNonEmptyLine(input.title);
  if (
    titleLine !== undefined &&
    (hasAnchoredReviewHeader(titleLine) ||
      EXACT_REVIEW_TITLE_PATTERN.test(titleLine) ||
      REVIEWER_PREFIX_TITLE_PATTERN.test(titleLine))
  ) {
    return true;
  }
  const taskFirstLine = firstNonEmptyLine(stripDelegatedTaskBoilerplate(input.task));
  return taskFirstLine !== undefined && hasAnchoredReviewHeader(taskFirstLine);
}

export function isReviewOrAuditDelegation(input: {
  readonly role?: string | null | undefined;
  readonly ownerRole?: string | null | undefined;
  readonly task?: string | null | undefined;
  readonly title?: string | null | undefined;
  readonly resumeFromTaskId?: NodeId | null | undefined;
  readonly subagents?: ReadonlyArray<ReviewDelegationClassificationSubagent> | undefined;
}): boolean {
  if (
    input.resumeFromTaskId != null &&
    input.subagents !== undefined &&
    input.subagents.length > 0
  ) {
    const byId = new Map<NodeId, ReviewDelegationClassificationSubagent>();
    for (const subagent of input.subagents) {
      byId.set(subagent.id, subagent);
    }
    const visited = new Set<NodeId>();
    let currentId: NodeId | null | undefined = input.resumeFromTaskId;
    while (currentId != null && !visited.has(currentId)) {
      visited.add(currentId);
      const ancestor = byId.get(currentId);
      if (ancestor === undefined) break;
      if (
        isDirectReviewOrAuditDelegation({
          ownerRole: ancestor.ownerRole,
          task: ancestor.prompt,
          title: ancestor.title,
        })
      ) {
        return true;
      }
      currentId = ancestor.resumedFromTaskId;
    }
  }
  return isDirectReviewOrAuditDelegation(input);
}

function compareReviewAttempts(
  left: ReviewDelegationAttemptRecord,
  right: ReviewDelegationAttemptRecord,
): number {
  if (left.timestampMs !== right.timestampMs) {
    return left.timestampMs - right.timestampMs;
  }
  if (left.sequence !== undefined && right.sequence !== undefined) {
    return left.sequence - right.sequence;
  }
  if (left.sequence === undefined && right.sequence !== undefined) {
    return -1;
  }
  if (left.sequence !== undefined && right.sequence === undefined) {
    return 1;
  }
  return (left.projectionIndex ?? 0) - (right.projectionIndex ?? 0);
}

export function evaluateReviewDelegationRetryStreak(
  attempts: ReadonlyArray<ReviewDelegationAttemptRecord>,
): ReviewDelegationRetryStreak {
  const ordered = attempts.toSorted(compareReviewAttempts);
  let consecutiveFailures = 0;
  let failures: Array<ReviewDelegationFailureEntry> = [];

  for (const attempt of ordered) {
    if (attempt.outcome === "completed") {
      consecutiveFailures = 0;
      failures = [];
      continue;
    }
    if (attempt.outcome !== "failed") {
      continue;
    }
    consecutiveFailures += 1;
    const rawDetail = attempt.failureDetail?.trim();
    failures.push({
      kind: attempt.kind,
      ...(attempt.taskId === undefined ? {} : { taskId: attempt.taskId }),
      ...(attempt.title == null || attempt.title.trim().length === 0
        ? {}
        : { title: attempt.title.trim() }),
      detail:
        rawDetail !== undefined && rawDetail.length > 0
          ? rawDetail
          : "Review/audit delegation failed without a recorded error message.",
    });
  }

  return {
    consecutiveFailures,
    failures,
  };
}

export function formatReviewDelegationRetryCapMessage(
  streak: ReviewDelegationRetryStreak,
  limit = MAX_CONSECUTIVE_FAILED_REVIEW_DELEGATIONS,
): string {
  const header = `Review/audit delegation retry cap reached: ${streak.consecutiveFailures} consecutive review/audit delegations failed or were rejected in this turn (limit: ${limit}). Stop retrying review/audit delegation in this turn and escalate to the user with the verbatim failure details below. A new user turn resets this cap.`;
  if (streak.failures.length === 0) {
    return header;
  }
  const formattedFailures = streak.failures.map((entry, index) => {
    const labelParts = [`Attempt ${index + 1}`];
    if (entry.taskId !== undefined) {
      labelParts.push(entry.taskId);
    } else if (entry.kind === "pre_dispatch") {
      labelParts.push("pre-dispatch rejection");
    }
    if (entry.title !== undefined && entry.title !== null && entry.title.length > 0) {
      labelParts.push(`"${entry.title}"`);
    }
    return `${labelParts.join(" - ")}:\n${entry.detail}`;
  });
  return `${header}\n\nPrior failure details:\n${formattedFailures.join("\n\n")}`;
}
