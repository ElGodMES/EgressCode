import type { NodeId } from "@egresscode/contracts";
import { stripDelegatedPromptMarker } from "@egresscode/shared/delegatedPrompt";

import {
  delegatedRoleFromPrompt,
  PREINJECTED_ROOT_CONTEXT_GUIDANCE,
  PREINJECTED_STANDING_CHILD_PREAMBLE,
  READ_ONLY_PREINJECTED_STANDING_CHILD_PREAMBLE,
  READ_ONLY_STANDING_CHILD_PREAMBLE,
  STANDING_CHILD_PREAMBLE,
  isIndependentReviewerRole,
  isReviewRoundRole,
  resolveSpecialistRoleId,
  stripLeadingHostEnvironment,
} from "./delegatedTaskModes.ts";

export const MAX_STALLED_REVIEW_ATTEMPTS = 2;
export const MAX_ITEM_REVIEW_PASSES = 6;
export const MAX_ITEM_IMPLEMENTATION_FIXES = 4;
const MAX_ITEM_TOTAL_REVIEW_PASSES = 12;
const MAX_ITEM_TOTAL_IMPLEMENTATION_FIXES = 8;

export function checklistDelegationLimits(item: {
  readonly capExtensions?:
    | ReadonlyArray<{
        readonly reviewIncrement: number;
        readonly fixIncrement: number;
      }>
    | undefined;
}) {
  let review = MAX_ITEM_REVIEW_PASSES;
  let fix = MAX_ITEM_IMPLEMENTATION_FIXES;
  for (const grant of item.capExtensions ?? []) {
    review = Math.min(review + grant.reviewIncrement, MAX_ITEM_TOTAL_REVIEW_PASSES);
    fix = Math.min(fix + grant.fixIncrement, MAX_ITEM_TOTAL_IMPLEMENTATION_FIXES);
  }
  return { review, fix };
}

export function checklistDelegationHeadroom(item: Parameters<typeof checklistDelegationLimits>[0]) {
  const limits = checklistDelegationLimits(item);
  return {
    review: MAX_ITEM_TOTAL_REVIEW_PASSES - limits.review,
    fix: MAX_ITEM_TOTAL_IMPLEMENTATION_FIXES - limits.fix,
  };
}

interface IndependentReviewVerdict {
  readonly taskId: NodeId;
  readonly timestampMs: number;
  readonly verdict: "pass" | "fail";
}

export function countImplementationFixes(
  verdicts: ReadonlyArray<IndependentReviewVerdict>,
  implementations: ReadonlyArray<{
    readonly taskId: NodeId;
    readonly dispatchedAtMs: number;
    readonly outcome: ReviewDelegationAttemptRecord["outcome"];
    readonly fixForReviewTaskId?: NodeId | null | undefined;
  }>,
) {
  // Equal timestamps do not establish completion order. Keep a tied FAIL in force and
  // use task IDs only to choose a stable causal reference among equivalent verdicts.
  const latestFirst = verdicts.toSorted(
    (left, right) =>
      right.timestampMs - left.timestampMs ||
      Number(left.verdict === "pass") - Number(right.verdict === "pass") ||
      left.taskId.localeCompare(right.taskId),
  );
  const fixes = new Set<NodeId>();
  for (const attempt of implementations) {
    if (attempt.outcome === "crashed" || attempt.fixForReviewTaskId === null) continue;
    if (attempt.fixForReviewTaskId !== undefined) {
      fixes.add(attempt.taskId);
      continue;
    }
    // Legacy records cannot establish causality when dispatch and verdict timestamps tie.
    const priorVerdict = latestFirst.find((entry) => entry.timestampMs < attempt.dispatchedAtMs);
    if (priorVerdict?.verdict === "fail") fixes.add(attempt.taskId);
  }
  const latest = latestFirst[0];
  return {
    count: fixes.size,
    fixForReviewTaskId: latest?.verdict === "fail" ? latest.taskId : undefined,
  };
}

const TEAM_REVIEW_HEADER_PATTERN = /^(?:Brief\s*:\s*)?Team\s+(Reviewer|Review|Audit)\b/i;
const BRACKET_REVIEW_HEADER_PATTERN = /^(?:Brief\s*:\s*)?\[(Reviewer|Review|Audit)\]/i;
const COLON_REVIEW_HEADER_PATTERN = /^(?:Brief\s*:\s*)?(Reviewer|Review|Audit)\s*:/i;
const DASH_REVIEW_HEADER_PATTERN = /^(?:Brief\s*:\s*)?(Reviewer|Review|Audit)\s+[—-]\s+/i;
const EXACT_REVIEW_ROLE_PATTERN = /^(?:Reviewer|Review|Audit)$/i;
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
  readonly outcome: "crashed" | "completed_fail" | "completed_pass" | "cancelled" | "active";
  readonly timestampMs: number;
  readonly sequence?: number | undefined;
  readonly projectionIndex?: number | undefined;
  readonly taskId?: NodeId | undefined;
  readonly title?: string | null | undefined;
  readonly diffFingerprint?: string | undefined;
  readonly failureDetail?: string | null | undefined;
}

interface ReviewDelegationFailureEntry {
  readonly outcome: "crashed" | "completed_fail";
  readonly taskId?: NodeId | undefined;
  readonly title?: string | null | undefined;
  readonly detail: string;
}

interface ReviewDelegationRetryStreak {
  readonly stalledAttempts: number;
  readonly completedPasses: number;
  readonly consecutiveFailures: number;
  readonly failures: ReadonlyArray<ReviewDelegationFailureEntry>;
  readonly passFailures: ReadonlyArray<ReviewDelegationFailureEntry>;
  readonly trippedReason: "stalled" | "max_passes" | null;
  readonly lastDiffFingerprint?: string | undefined;
}

const MODEL_MISMATCH_PREFIX_RE =
  /^Requested model [^\n]+; the provider reported running [^\n]+\.\r?\n\r?\n/;
const LEADING_VERDICT_DECORATION_RE = /^[#*>_`\-\s]+/;
const FIRST_LINE_FAIL_RE =
  /^(?:[`*_]*verdict[`*_]*\s*[:=-][`*_]*\s*)?[`*_]*(?:FAIL(?:ED)?|REJECT(?:ED)?)\b/i;
const FIRST_LINE_PASS_RE =
  /^(?:[`*_]*verdict[`*_]*\s*[:=-][`*_]*\s*)?[`*_]*(?:PASS(?:ED)?|APPROVE(?:D)?)\b/i;
const EXPLICIT_VERDICT_FAIL_RE =
  /^[`*_]*verdict[`*_]*\s*[:=-][`*_]*\s*[`*_]*(?:FAIL(?:ED)?|REJECT(?:ED)?)\b/i;
const EXPLICIT_VERDICT_PASS_RE =
  /^[`*_]*verdict[`*_]*\s*[:=-][`*_]*\s*[`*_]*(?:PASS(?:ED)?|APPROVE(?:D)?)\b/i;

export function parseReviewVerdict(
  summary: string | null | undefined,
): "pass" | "fail" | "unknown" {
  if (!summary) return "unknown";
  const body = summary.replace(MODEL_MISMATCH_PREFIX_RE, "");
  const lines = body
    .split(/\r?\n/)
    .map((line) => line.replace(LEADING_VERDICT_DECORATION_RE, "").trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return "unknown";
  const firstLine = lines[0]!;
  if (FIRST_LINE_FAIL_RE.test(firstLine)) return "fail";
  if (FIRST_LINE_PASS_RE.test(firstLine)) return "pass";
  for (let index = 1; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (EXPLICIT_VERDICT_FAIL_RE.test(line)) return "fail";
    if (EXPLICIT_VERDICT_PASS_RE.test(line)) return "pass";
  }
  return "unknown";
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
    for (const preamble of [
      STANDING_CHILD_PREAMBLE,
      PREINJECTED_STANDING_CHILD_PREAMBLE,
      READ_ONLY_STANDING_CHILD_PREAMBLE,
      READ_ONLY_PREINJECTED_STANDING_CHILD_PREAMBLE,
    ]) {
      if (rest.startsWith(preamble)) {
        rest = rest.slice(preamble.length).trimStart();
      }
    }
    rest = stripLeadingHostEnvironment(rest);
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

function anchoredReviewHeaderRole(line: string | undefined): string | undefined {
  if (line === undefined) return undefined;
  return (
    TEAM_REVIEW_HEADER_PATTERN.exec(line)?.[1] ??
    BRACKET_REVIEW_HEADER_PATTERN.exec(line)?.[1] ??
    COLON_REVIEW_HEADER_PATTERN.exec(line)?.[1] ??
    DASH_REVIEW_HEADER_PATTERN.exec(line)?.[1]
  )?.toLowerCase();
}

function legacyReviewTitleRole(line: string | undefined): string | undefined {
  if (line === undefined) return undefined;
  return (
    anchoredReviewHeaderRole(line) ??
    EXACT_REVIEW_ROLE_PATTERN.exec(line)?.[0].toLowerCase() ??
    (REVIEWER_PREFIX_TITLE_PATTERN.test(line) ? "reviewer" : undefined)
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
  return (
    legacyReviewTitleRole(firstNonEmptyLine(input.title)) !== undefined ||
    anchoredReviewHeaderRole(firstNonEmptyLine(stripDelegatedTaskBoilerplate(input.task))) !==
      undefined
  );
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

function isImplementationDelegationRole(role: string | undefined): boolean {
  return (
    role === "coder" ||
    role === "implementation" ||
    role === "implementer" ||
    role === "debugger" ||
    role === "integration-specialist"
  );
}

function classifyChecklistRole(role: string | undefined) {
  return {
    countsAsReview: role === "audit" || isReviewRoundRole(role),
    suppliesVerdict: isIndependentReviewerRole(role),
    isImplementation: isImplementationDelegationRole(role),
  };
}

const BRIEF_HEADER_PREFIX = /^Brief\s*:\s*/i;
const LEGACY_GENERIC_ROLE_HEADER =
  /^(?:Team\s+)?(Coder|Implementation|Planner|Inspector|Design(?:er)?|Research|Test|General)(?:\s*[:.]|\s+[-—]\s+|\s*$)/i;

function firstLegacyRoleHeader(text: string | null | undefined): string | undefined {
  const header = text?.trimStart().replace(BRIEF_HEADER_PREFIX, "") ?? "";
  return firstNonEmptyLine(stripDelegatedPromptMarker(header));
}

function anchoredChecklistRole(line: string | undefined): string | undefined {
  // A role preamble is authoritative only at the start of the actual task.
  if (line === undefined || delegatedRoleFromPrompt(line) !== undefined) return undefined;
  return canonicalChecklistRole(
    anchoredReviewHeaderRole(line) ??
      EXACT_REVIEW_ROLE_PATTERN.exec(line)?.[0].toLowerCase() ??
      LEGACY_GENERIC_ROLE_HEADER.exec(line)?.[1]?.toLowerCase() ??
      resolveSpecialistRoleId(undefined, line),
  );
}

function canonicalChecklistRole(role: string | undefined): string | undefined {
  return resolveSpecialistRoleId(role) ?? role;
}

export function classifyChecklistReview(input: {
  readonly ownerRole?: string | null | undefined;
  readonly fixForReviewTaskId?: NodeId | null | undefined;
  readonly task?: string | null | undefined;
  readonly title?: string | null | undefined;
}) {
  const persistedRole = normalizeRoleToken(input.ownerRole);
  if (persistedRole !== undefined) return classifyChecklistRole(persistedRole);
  // Both ordinary and corrective budget decisions only come from implementation admission.
  if (input.fixForReviewTaskId !== undefined) return classifyChecklistRole("coder");

  const task = stripDelegatedTaskBoilerplate(input.task);
  const promptRole = normalizeRoleToken(delegatedRoleFromPrompt(task));
  if (promptRole !== undefined && promptRole !== "general") {
    return classifyChecklistRole(canonicalChecklistRole(promptRole));
  }

  const titleLine = firstLegacyRoleHeader(input.title);
  const titleRole = anchoredChecklistRole(titleLine) ?? legacyReviewTitleRole(titleLine);
  const taskRole = anchoredChecklistRole(firstLegacyRoleHeader(task));
  // Conflicting loose headers can reserve a slot but cannot establish a verdict or a fix.
  if (titleRole !== undefined && taskRole !== undefined && titleRole !== taskRole) {
    return {
      countsAsReview:
        classifyChecklistRole(titleRole).countsAsReview ||
        classifyChecklistRole(taskRole).countsAsReview,
      suppliesVerdict: false,
      isImplementation: false,
    };
  }
  return classifyChecklistRole(titleRole ?? taskRole);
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
  options?: {
    readonly currentDiffFingerprint?: string | undefined;
    readonly checklistItemId?: string | undefined;
    readonly stalledLimit?: number | undefined;
    readonly maxPasses?: number | undefined;
    readonly enforcePassCap?: boolean | undefined;
  },
): ReviewDelegationRetryStreak {
  const ordered = attempts.toSorted(compareReviewAttempts);
  let consecutiveCrashes = 0;
  let crashFailures: Array<ReviewDelegationFailureEntry> = [];
  let unchangedDiffStalled = 0;
  let diffStalledFailures: Array<ReviewDelegationFailureEntry> = [];
  let completedPasses = 0;
  const passFailures: Array<ReviewDelegationFailureEntry> = [];
  let lastDiffFingerprint: string | undefined;

  for (const attempt of ordered) {
    if (attempt.outcome === "cancelled" || attempt.outcome === "active") {
      continue;
    }
    if (attempt.outcome === "completed_pass") {
      consecutiveCrashes = 0;
      crashFailures = [];
      unchangedDiffStalled = 0;
      diffStalledFailures = [];
      completedPasses += 1;
      lastDiffFingerprint = attempt.diffFingerprint;
      continue;
    }

    const rawDetail = attempt.failureDetail?.trim();
    const entry: ReviewDelegationFailureEntry = {
      outcome: attempt.outcome,
      ...(attempt.taskId === undefined ? {} : { taskId: attempt.taskId }),
      ...(attempt.title == null || attempt.title.trim().length === 0
        ? {}
        : { title: attempt.title.trim() }),
      detail:
        rawDetail !== undefined && rawDetail.length > 0
          ? rawDetail
          : "Review/audit delegation failed without a recorded error message.",
    };

    if (attempt.outcome === "crashed") {
      consecutiveCrashes += 1;
      crashFailures.push(entry);
      continue;
    }

    consecutiveCrashes = 0;
    crashFailures = [];
    completedPasses += 1;
    passFailures.push(entry);

    if (attempt.diffFingerprint === undefined) {
      unchangedDiffStalled = 0;
      diffStalledFailures = [];
      lastDiffFingerprint = undefined;
      continue;
    }

    if (lastDiffFingerprint !== undefined && attempt.diffFingerprint !== lastDiffFingerprint) {
      unchangedDiffStalled = 0;
      diffStalledFailures = [];
    }
    lastDiffFingerprint = attempt.diffFingerprint;
    unchangedDiffStalled += 1;
    diffStalledFailures.push(entry);
  }

  if (
    options?.currentDiffFingerprint === undefined ||
    lastDiffFingerprint === undefined ||
    options.currentDiffFingerprint !== lastDiffFingerprint
  ) {
    unchangedDiffStalled = 0;
    diffStalledFailures = [];
  }

  const stalledAttempts = Math.max(consecutiveCrashes, unchangedDiffStalled);
  const failures = consecutiveCrashes >= unchangedDiffStalled ? crashFailures : diffStalledFailures;
  const stalledLimit = options?.stalledLimit ?? MAX_STALLED_REVIEW_ATTEMPTS;
  const maxPasses = options?.maxPasses ?? MAX_ITEM_REVIEW_PASSES;
  const enforcePassCap = options?.enforcePassCap ?? options?.checklistItemId !== undefined;
  const trippedReason =
    stalledAttempts >= stalledLimit
      ? "stalled"
      : enforcePassCap && completedPasses >= maxPasses
        ? "max_passes"
        : null;

  return {
    stalledAttempts,
    completedPasses,
    consecutiveFailures: stalledAttempts,
    failures,
    passFailures,
    trippedReason,
    ...(lastDiffFingerprint === undefined ? {} : { lastDiffFingerprint }),
  };
}

function formatFailureEntries(entries: ReadonlyArray<ReviewDelegationFailureEntry>): string {
  const formattedFailures = entries.map((entry, index) => {
    const labelParts = [`Attempt ${index + 1}`];
    if (entry.taskId !== undefined) {
      labelParts.push(entry.taskId);
    } else {
      labelParts.push(entry.outcome === "crashed" ? "crashed" : "completed FAIL");
    }
    if (entry.title !== undefined && entry.title !== null && entry.title.length > 0) {
      labelParts.push(`"${entry.title}"`);
    }
    return `${labelParts.join(" - ")}:\n${entry.detail}`;
  });
  return formattedFailures.join("\n\n");
}

export function formatReviewDelegationRetryCapMessage(
  streak: ReviewDelegationRetryStreak,
  options?: {
    readonly stalledLimit?: number | undefined;
    readonly maxPasses?: number | undefined;
    readonly checklistItemId?: string | undefined;
  },
): string {
  const stalledLimit = options?.stalledLimit ?? MAX_STALLED_REVIEW_ATTEMPTS;
  const maxPasses = options?.maxPasses ?? MAX_ITEM_REVIEW_PASSES;
  if (streak.trippedReason === "max_passes") {
    const scopeLabel =
      options?.checklistItemId === undefined
        ? ""
        : ` for checklist item ${options.checklistItemId}`;
    const header = `Review/audit delegation pass ceiling reached${scopeLabel}: ${streak.completedPasses} completed review passes ran in this turn (limit: ${maxPasses}). Stop retrying review/audit delegation in this turn and escalate to the user with the verbatim findings below. A new user turn resets this cap.`;
    return streak.passFailures.length === 0
      ? header
      : `${header}\n\nPrior failure details:\n${formatFailureEntries(streak.passFailures)}`;
  }

  const header = `Review/audit delegation retry cap reached: ${streak.stalledAttempts} stalled review/audit delegations (consecutively crashed or unchanged-diff FAIL) in this turn (limit: ${stalledLimit}). Stop retrying review/audit delegation in this turn and escalate to the user with the verbatim failure details below. A new user turn resets this cap.`;
  if (streak.failures.length === 0) {
    return header;
  }
  return `${header}\n\nPrior failure details:\n${formatFailureEntries(streak.failures)}`;
}
