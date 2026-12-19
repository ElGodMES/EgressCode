import {
  DEFAULT_USAGE_SAVER_SETTINGS,
  type UsageSaverSettings,
  type CompletionReceiptSummary,
  type ContextTransferId,
  type NodeId,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadShell,
  type OrchestratorMcpDelegateTaskInput,
  type OrchestratorMcpDelegateTaskResult,
  type OrchestratorMcpFailure,
  type OrchestratorMcpTaskTier,
  type ProjectId,
  type ProviderInstanceId,
  type RunId,
  type ServerSettings as ServerSettingsData,
  type SimMemoryDomain,
  type SubagentTokenBudget,
  type SubagentTokenBudgetRoleKey,
  type ThreadId,
} from "@egresscode/contracts";
import * as HostProcess from "@egresscode/shared/HostProcess";
import { agentTeamTeammateLane } from "@egresscode/shared/agentTeamSend";
import { MAX_LINEAGE_DEPTH } from "@egresscode/shared/scratchpad";
import {
  isAbsolutePath,
  normalizeProjectPathForComparison,
  normalizeProjectPathForDispatch,
} from "@egresscode/shared/path";
import { resolveProjectSettings } from "@egresscode/shared/projectSettings";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ServerConfig from "../config.ts";
import type { SimMemoryInjectedRef } from "../persistence/SimMemoryRepository.ts";
import * as SimMemoryService from "../simMemory/SimMemoryService.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import { isLiveCallerShell } from "./threadAccess.ts";
import { resolveEffectiveSubagentBudget } from "../orchestration-v2/SubagentTokenBudgetGuard.ts";
import {
  hasHostEnvironmentTag,
  HostEnvironmentProbe,
} from "../environment/HostEnvironmentProbe.ts";
import {
  type ContextPreinjectionStatus,
  DELEGATED_ROOT_CONTEXT_MAX_BYTES,
  DELEGATED_TEAM_STATE_DEFAULT_INLINE_MAX_BYTES,
  type DelegatedRootContextCaps,
  createDelegatedRootContextLoader,
  earliestRootRun,
  earliestWorkspacePreparedRun,
  filterSelectedSimMemoryForBoundedContext,
  inferSimMemoryDomain,
  loadPreinjectedRootContextWithSelection,
  type PreinjectedRootContextSelection,
  selectWorkspaceRoot,
  utf8ByteLength,
} from "./delegatedRootContext.ts";
import { exactLessonRootPath } from "./projectLessonStorage.ts";
import { isLessonRole } from "./toolkits/lesson/tools.ts";
import {
  delegatedRoleEvidence,
  isVerificationRole,
  resolveSpecialistRoleId,
  splitLeadingHostEnvironment,
} from "./delegatedTaskModes.ts";
import { defaultDelegatedTokenBudget } from "./delegatedTaskDefaults.ts";
import {
  findOutOfScopeReceiptFiles,
  GitReceiptError,
  isDelegatedReceiptExempt,
  matchesGitReceiptRootDirectory,
  resolveDelegatedTaskGitWorktree,
  sameGitReceiptDirectory,
} from "./delegatedTaskReceiptGitState.ts";
import {
  classifyChecklistReview,
  evaluateReviewDelegationRetryStreak,
  parseReviewVerdict,
  type ReviewDelegationAttemptRecord,
} from "./reviewDelegationRetryCap.ts";
import {
  listTeamCompletionReceiptRecords,
  normalizeRootErrorSignature,
  readTeamChecklist,
  readTeamDelegatedTaskBudgetHistory,
  readTeamDelegatedTaskContext,
  resolveTeamThreadId,
  type TeamDelegatedTaskContext,
  type TeamScratchpadScope,
  teamScratchpadScope,
  withTeamDelegatedTaskRegistration,
} from "../teamScratchpadStore.ts";
import {
  delegationBudgetReadFailure,
  failure,
  longestFitting,
  recoverOptionalMcpOperation,
  recoverOptionalMcpOperationWithFallback,
} from "./OrchestratorOperationRecovery.ts";

export type ReviewReceipt = Effect.Success<
  ReturnType<typeof listTeamCompletionReceiptRecords>
>[number];
export type ReviewItem = {
  readonly id: string;
  readonly root?: string | undefined;
  readonly baseSha?: string | null | undefined;
  readonly files?: readonly string[] | undefined;
};

export function formatReviewerDiffTruncationHint(
  totalBytes: number,
  limitBytes: number,
  ecDiffCall: string,
  label: "diff" | "handoff",
): string {
  return `[... ${label} truncated from ${totalBytes} to ${limitBytes} UTF-8 bytes; call ${ecDiffCall} for full diff ...]`;
}

export function truncateReviewerDiffUtf8(
  diffText: string,
  maxBytes: number,
  ecDiffCall: string,
): string {
  const bytes = Buffer.from(diffText, "utf8");
  if (bytes.length <= maxBytes) return diffText;
  const marker = `\n${formatReviewerDiffTruncationHint(bytes.length, maxBytes, ecDiffCall, "diff")}`;
  const markerBytes = Buffer.byteLength(marker, "utf8");
  if (maxBytes <= markerBytes) {
    return new TextDecoder().decode(bytes.subarray(0, maxBytes), { stream: true });
  }
  const bodyBudget = maxBytes - markerBytes;
  const lastNewline = bytes.lastIndexOf(10, bodyBudget);
  const prefix =
    lastNewline > 0
      ? bytes.subarray(0, lastNewline).toString("utf8").replace(/\r$/, "")
      : new TextDecoder().decode(bytes.subarray(0, bodyBudget), { stream: true });
  return `${prefix}${marker}`;
}

export function normalizeDelegatedOwnerRole(
  role: string | undefined,
  prompt?: string | undefined,
  title?: string | undefined,
): string | undefined {
  const specialist = resolveSpecialistRoleId(role, prompt, title);
  switch (role) {
    case "implementation":
      return specialist !== undefined && specialist !== "implementer" ? specialist : "coder";
    case "design":
      return "designer";
    case "review":
      return specialist === "security-reviewer" ? "security-reviewer" : "reviewer";
    case "research":
      return specialist ?? "researcher";
    case "test":
      return specialist ?? "test-engineer";
    default: {
      if (specialist !== undefined && (role === undefined || role === "general")) {
        return specialist;
      }
      const trimmed = role?.trim();
      return trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined;
    }
  }
}

function normalizeTokenBudgetRoleKey(
  role: string | undefined,
): Exclude<SubagentTokenBudgetRoleKey, "default"> | undefined {
  switch (normalizeDelegatedOwnerRole(role)?.toLowerCase()) {
    case "inspector":
    case "researcher":
    case "research":
      return "inspector";
    case "planner":
    case "architect":
      return "planner";
    case "coder":
    case "implementer":
    case "debugger":
    case "test-engineer":
    case "performance-specialist":
    case "integration-specialist":
      return "coder";
    case "designer":
      return "designer";
    case "reviewer":
    case "security-reviewer":
      return "reviewer";
    default:
      return undefined;
  }
}

export function validateAndNormalizeTokenBudget(
  budget: SubagentTokenBudget | undefined,
): Effect.Effect<SubagentTokenBudget | undefined, OrchestratorMcpFailure> {
  if (budget === undefined) return Effect.undefined;
  if (budget.soft !== undefined && (!Number.isInteger(budget.soft) || budget.soft <= 0)) {
    return Effect.fail(failure("invalid_request", "tokenBudget.soft must be a positive integer."));
  }
  if (budget.hard !== undefined && (!Number.isInteger(budget.hard) || budget.hard <= 0)) {
    return Effect.fail(failure("invalid_request", "tokenBudget.hard must be a positive integer."));
  }
  if (budget.soft !== undefined && budget.hard !== undefined && budget.soft >= budget.hard) {
    return Effect.fail(
      failure("invalid_request", "tokenBudget.soft must be less than tokenBudget.hard."),
    );
  }
  if (budget.soft === undefined && budget.hard === undefined) {
    return Effect.undefined;
  }
  return Effect.succeed({
    ...(budget.soft === undefined ? {} : { soft: budget.soft }),
    ...(budget.hard === undefined ? {} : { hard: budget.hard }),
  });
}

export function resolveRoleTokenBudget(
  settings: ServerSettingsData | undefined,
  role: string | undefined,
  options?: {
    readonly projectId?: ProjectId | undefined;
    readonly prompt?: string | undefined;
    readonly title?: string | undefined;
    readonly tier?: OrchestratorMcpTaskTier | undefined;
  },
): SubagentTokenBudget | undefined {
  const budgets = settings?.subagentTokenBudgets;
  const roleKey = normalizeTokenBudgetRoleKey(role);
  const explicitCandidate =
    budgets !== undefined
      ? ((roleKey !== undefined ? budgets[roleKey] : undefined) ?? budgets.default)
      : undefined;
  const explicitBudget =
    explicitCandidate !== undefined &&
    (explicitCandidate.soft !== undefined || explicitCandidate.hard !== undefined)
      ? explicitCandidate
      : undefined;
  if (explicitBudget !== undefined) {
    return explicitBudget;
  }
  if (settings === undefined) return undefined;
  const resolvedProject =
    options?.projectId !== undefined
      ? resolveProjectSettings(settings, options.projectId)
      : undefined;
  const projectUsageSaverOverride = resolvedProject?.overrides.usageSaver;
  const usageSaver =
    projectUsageSaverOverride ??
    resolvedProject?.settings.usageSaver ??
    settings.usageSaver ??
    settings.adaptiveExecution?.usageSaver;
  if (usageSaver === undefined) return undefined;
  // Derive Usage Saver subagent budgets when explicitly configured away from default
  // or when custom budgets / efficiency-first / maximum-verification presets are active.
  if (
    usageSaver.mode === DEFAULT_USAGE_SAVER_SETTINGS.mode &&
    usageSaver.customBudget === undefined &&
    projectUsageSaverOverride === undefined
  ) {
    return undefined;
  }
  const derived = resolveEffectiveSubagentBudget({
    usageSaver,
    isVerificationRole: isVerificationRole(role, options?.prompt, options?.title),
  }).tokenBudget;
  if (
    derived !== undefined &&
    (usageSaver.mode === "quality-first" || usageSaver.mode === "maximum-verification")
  ) {
    const baseline = defaultDelegatedTokenBudget({ role, tier: options?.tier });
    if (baseline !== undefined) {
      return {
        ...(derived.soft !== undefined ? { soft: Math.max(derived.soft, baseline.soft) } : {}),
        ...(derived.hard !== undefined ? { hard: Math.max(derived.hard, baseline.hard) } : {}),
      };
    }
  }
  return derived;
}

const RECOVERY_CONTEXT_MAX_BYTES = 16_384;
export const RECOVERY_GIT_STATUS_MAX_BYTES = 3_072;
export const RECOVERY_GIT_DIFF_MAX_BYTES = 3_072;
export const RECOVERY_PRIOR_SUMMARY_MAX_BYTES = 4_096;
export const RECOVERY_PRIOR_HANDOFFS_MAX_BYTES = 3_072;
export const RECOVERY_SCRATCHPAD_TAIL_MAX_BYTES = 4_096;
// One shared byte budget for the Turn-1 context blocks (recovery, workspace,
// handoff) so a resumed task cannot stack all three at their individual caps.
export const TURN1_CONTEXT_BLOCKS_MAX_BYTES = 32_768;

export function truncateRecoveryUtf8(text: string, maxBytes: number, label: string): string {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return text;
  const marker = `\n[... ${label} truncated from ${bytes.length} to ${maxBytes} UTF-8 bytes ...]`;
  const markerBytes = Buffer.byteLength(marker, "utf8");
  if (maxBytes <= markerBytes) {
    return new TextDecoder().decode(bytes.subarray(0, Math.max(0, maxBytes)), { stream: true });
  }
  const bodyBudget = maxBytes - markerBytes;
  const lastNewline = bytes.lastIndexOf(10, bodyBudget);
  const prefix =
    lastNewline > 0
      ? bytes.subarray(0, lastNewline).toString("utf8").replace(/\r$/, "")
      : new TextDecoder().decode(bytes.subarray(0, bodyBudget), { stream: true });
  return `${prefix}${marker}`;
}

function formatRecoveryContext(body: string): string {
  const wrapperOverhead = Buffer.byteLength(
    `<recovery_context chars="${RECOVERY_CONTEXT_MAX_BYTES}">\n\n</recovery_context>`,
    "utf8",
  );
  const boundedBody = truncateRecoveryUtf8(
    body,
    Math.max(0, RECOVERY_CONTEXT_MAX_BYTES - wrapperOverhead),
    "recovery_context",
  );
  return `<recovery_context chars="${boundedBody.length}">\n${boundedBody}\n</recovery_context>`;
}

const PREINJECTED_WORKSPACE_CLOSE_TAG = "\n</preinjected_workspace_context>";

function truncatePreinjectedWorkspaceContext(block: string, maxBytes: number): string | undefined {
  if (maxBytes <= 0 || block.length === 0) return undefined;
  if (Buffer.byteLength(block, "utf8") <= maxBytes) return block;
  const { hostEnvironment, rest } = splitLeadingHostEnvironment(block);
  if (hostEnvironment !== undefined) {
    const hostBytes = Buffer.byteLength(`${hostEnvironment}\n\n`, "utf8");
    if (Buffer.byteLength(hostEnvironment, "utf8") > maxBytes) return undefined;
    const boundedRest = truncatePreinjectedWorkspaceContext(rest, maxBytes - hostBytes);
    return boundedRest === undefined ? hostEnvironment : `${hostEnvironment}\n\n${boundedRest}`;
  }
  if (
    !block.startsWith("<preinjected_workspace_context") ||
    !block.endsWith(PREINJECTED_WORKSPACE_CLOSE_TAG)
  ) {
    return undefined;
  }
  const openTagEnd = block.indexOf(">");
  if (openTagEnd === -1) return undefined;
  const header = `${block.slice(0, openTagEnd + 1)}\n`;
  const body = block
    .slice(openTagEnd + 1, -PREINJECTED_WORKSPACE_CLOSE_TAG.length)
    .replace(/^\r?\n/, "");
  const overhead =
    Buffer.byteLength(header, "utf8") + Buffer.byteLength(PREINJECTED_WORKSPACE_CLOSE_TAG, "utf8");
  const bodyBudget = maxBytes - overhead;
  if (bodyBudget <= 0) return undefined;
  const boundedBody = truncateRecoveryUtf8(body, bodyBudget, "workspace context");
  if (boundedBody.length === 0) return undefined;
  return `${header}${boundedBody}${PREINJECTED_WORKSPACE_CLOSE_TAG}`;
}

export function boundTurn1ContextBlocks(input: {
  readonly recoveryContext?: string | undefined;
  readonly preinjectedRootContext?: string | undefined;
  readonly handoffContext?: string | undefined;
  readonly maxBytes?: number;
  readonly selectedSimMemorySpans?: PreinjectedRootContextSelection["selectedSimMemorySpans"];
}): {
  readonly formattedRecoveryContext: string | undefined;
  readonly preinjectedRootContext: string | undefined;
  readonly handoffContext: string | undefined;
  readonly selectedSimMemory: ReadonlyArray<SimMemoryInjectedRef>;
} {
  let remaining = Math.max(0, input.maxBytes ?? TURN1_CONTEXT_BLOCKS_MAX_BYTES);
  let formattedRecoveryContext: string | undefined;
  if (input.recoveryContext !== undefined && input.recoveryContext.length > 0 && remaining > 0) {
    const formatted = formatRecoveryContext(input.recoveryContext);
    if (Buffer.byteLength(formatted, "utf8") <= remaining) {
      formattedRecoveryContext = formatted;
      remaining = Math.max(0, remaining - Buffer.byteLength(formatted, "utf8"));
    } else {
      const wrapperOverhead = Buffer.byteLength(
        `<recovery_context chars="${remaining}">\n\n</recovery_context>`,
        "utf8",
      );
      const bodyBudget = Math.max(0, remaining - wrapperOverhead);
      if (bodyBudget > 0) {
        const boundedBody = truncateRecoveryUtf8(
          input.recoveryContext,
          bodyBudget,
          "recovery_context",
        );
        if (boundedBody.length > 0) {
          formattedRecoveryContext = `<recovery_context chars="${boundedBody.length}">\n${boundedBody}\n</recovery_context>`;
          remaining = Math.max(0, remaining - Buffer.byteLength(formattedRecoveryContext, "utf8"));
        }
      }
    }
  }

  let preinjectedRootContext: string | undefined;
  if (
    input.preinjectedRootContext !== undefined &&
    input.preinjectedRootContext.length > 0 &&
    remaining > 0
  ) {
    const bounded = truncatePreinjectedWorkspaceContext(input.preinjectedRootContext, remaining);
    if (bounded !== undefined && bounded.length > 0) {
      preinjectedRootContext = bounded;
      remaining = Math.max(0, remaining - Buffer.byteLength(bounded, "utf8"));
    }
  }

  let handoffContext: string | undefined;
  if (input.handoffContext !== undefined && input.handoffContext.length > 0 && remaining > 0) {
    const bounded = truncateRecoveryUtf8(input.handoffContext, remaining, "handoff context");
    if (bounded.length > 0) {
      handoffContext = bounded;
      remaining = Math.max(0, remaining - Buffer.byteLength(bounded, "utf8"));
    }
  }

  return {
    formattedRecoveryContext,
    preinjectedRootContext,
    handoffContext,
    selectedSimMemory: filterSelectedSimMemoryForBoundedContext(
      input.preinjectedRootContext ?? "",
      preinjectedRootContext,
      input.selectedSimMemorySpans,
    ),
  };
}

function utf8Prefix(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return text;
  // stream: true drops a trailing partial sequence, so no code point is split.
  return new TextDecoder().decode(bytes.subarray(0, maxBytes), { stream: true });
}

function clipUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  return maxBytes <= 3 ? utf8Prefix(text, maxBytes) : `${utf8Prefix(text, maxBytes - 3)}...`;
}

const singleLine = (text: string) => text.replace(/\s+/g, " ").trim();

export const HANDOFF_POINTER_MAX_BYTES = 600;

// A scratchpad-recorded handoff collapses to a pointer. Lines are allocated in
// priority order (identity, lookup hint, files, entry, excerpt) and each is
// clipped to the bytes left, so the joined pointer never exceeds maxBytes.
export function formatHandoffPointer(input: {
  readonly taskId: string;
  readonly entryId?: string | undefined;
  readonly status: string;
  readonly heading: string;
  readonly author: string;
  readonly files: ReadonlyArray<string>;
  readonly summary: string;
  readonly maxBytes?: number;
}): string {
  const author = clipUtf8(singleLine(input.author) || "teammate", 48);
  let remaining = (input.maxBytes ?? HANDOFF_POINTER_MAX_BYTES) + 1;
  const take = (line: string, cap: number) => {
    const room = Math.min(cap, remaining - 1);
    if (room < 8) return undefined;
    const clipped = clipUtf8(line, room);
    if (clipped.length === 0) return undefined;
    remaining -= Buffer.byteLength(clipped, "utf8") + 1;
    return clipped;
  };
  const formatFiles = (budget: number) => {
    const prefix = "- files: ";
    let line = prefix;
    let shown = 0;
    for (const file of input.files) {
      const entry = `${shown === 0 ? "" : ", "}${clipUtf8(singleLine(file), 120)}`;
      const suffix =
        shown + 1 < input.files.length ? ` (+${input.files.length - shown - 1} more)` : "";
      if (Buffer.byteLength(line + entry + suffix, "utf8") > budget) break;
      line += entry;
      shown += 1;
    }
    if (shown === 0) return `${prefix}${input.files.length} changed`;
    return shown < input.files.length ? `${line} (+${input.files.length - shown} more)` : line;
  };

  const header = take(
    `Task ${singleLine(input.taskId)} (${singleLine(input.status)}) recorded its full summary in the team scratchpad.`,
    200,
  );
  const lookup = input.entryId
    ? `id: ${JSON.stringify(input.entryId)}`
    : `author: ${JSON.stringify(author)}, tail: 5`;
  const hint = take(`- read: ec_scratchpad(action: "read", ${lookup})`, 160);
  const files =
    input.files.length === 0 ? undefined : take(formatFiles(Math.min(160, remaining - 1)), 160);
  const entry = take(`- entry: ### [${author}] ${singleLine(input.heading)}`, 160);
  const excerpt =
    remaining - 1 >= 32
      ? take(`- excerpt: ${singleLine(input.summary)}`, remaining - 1)
      : undefined;
  return [header, entry, files, hint, excerpt]
    .filter((line): line is string => line !== undefined)
    .join("\n");
}

const CHECKPOINT_HANDOFF_PREFIX_RE =
  /^Requested model [^\n]+; the provider reported running [^\n]+\.\n\n/;

export function parseCheckpointHandoffId(summary: string): string | undefined {
  const stripped = summary
    .replace(CHECKPOINT_HANDOFF_PREFIX_RE, "")
    .replace(/^\uFEFF/, "")
    .trimStart();
  const nl = stripped.indexOf("\n");
  const firstLine = (nl === -1 ? stripped : stripped.slice(0, nl)).trim();
  const match = /^Checkpoint:\s*([A-Za-z0-9_.:-]+)\s*$/i.exec(firstLine);
  return match?.[1];
}

function parseCheckpointNoteFields(note: string):
  | {
      readonly finding: string;
      readonly evidence: string;
      readonly next: string;
    }
  | undefined {
  let finding: string | undefined;
  let evidence: string | undefined;
  let next: string | undefined;
  for (const rawLine of note.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    const findingMatch = /^(?:[-*]\s+)?Finding:\s*(.+)$/i.exec(line);
    if (findingMatch) {
      if (finding !== undefined) return undefined;
      finding = singleLine(findingMatch[1]!);
      continue;
    }
    const evidenceMatch = /^(?:[-*]\s+)?Evidence:\s*(.+)$/i.exec(line);
    if (evidenceMatch) {
      if (evidence !== undefined) return undefined;
      evidence = singleLine(evidenceMatch[1]!);
      continue;
    }
    const nextMatch = /^(?:[-*]\s+)?Next:\s*(.+)$/i.exec(line);
    if (nextMatch) {
      if (next !== undefined) return undefined;
      next = singleLine(nextMatch[1]!);
      continue;
    }
  }
  if (!finding || !evidence || !next) return undefined;
  return { finding, evidence, next };
}

export function shortReceiptRevision(headSha: string | null | undefined): string | undefined {
  const trimmed = headSha?.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, 12);
}

export function formatCheckpointHandoff(input: {
  readonly status: string;
  readonly entryId: string;
  readonly checkpoint?: { readonly path: string; readonly note: string } | undefined;
  readonly receiptStatus?: CompletionReceiptSummary["status"] | undefined;
  readonly shortRevision?: string | undefined;
  readonly maxBytes?: number;
}): string {
  const maxBytes = Math.max(0, input.maxBytes ?? HANDOFF_POINTER_MAX_BYTES);
  const entryId = singleLine(input.entryId);
  const status = singleLine(input.status);
  const receiptLine =
    input.receiptStatus !== undefined
      ? `- receipt: ${singleLine(input.receiptStatus)}${
          input.shortRevision ? ` (${singleLine(input.shortRevision)})` : ""
        }`
      : undefined;

  if (input.checkpoint !== undefined) {
    const fields = parseCheckpointNoteFields(input.checkpoint.note);
    if (fields !== undefined) {
      const verifiedLines = [
        `Checkpoint (${status}): ec_scratchpad(action: "read", id: ${JSON.stringify(entryId)})`,
        `- source: ${singleLine(input.checkpoint.path)}`,
        ...(receiptLine === undefined ? [] : [receiptLine]),
        `- reported finding: ${fields.finding}`,
        `- reported evidence: ${fields.evidence}`,
        `- reported next: ${fields.next}`,
      ];
      const candidate = verifiedLines.join("\n");
      if (Buffer.byteLength(candidate, "utf8") <= maxBytes) {
        return candidate;
      }
    }
  }

  let remaining = maxBytes + 1;
  const take = (line: string, cap: number) => {
    const room = Math.min(cap, remaining - 1);
    if (room < 8) return undefined;
    const clipped = clipUtf8(line, room);
    if (clipped.length === 0) return undefined;
    remaining -= Buffer.byteLength(clipped, "utf8") + 1;
    return clipped;
  };
  const readHint = take(
    `- read: ec_scratchpad(action: "read", id: ${JSON.stringify(entryId)})`,
    140,
  );
  const reservedReceipt = receiptLine !== undefined ? take(receiptLine, 80) : undefined;
  const header = take(
    `Checkpoint ${entryId} (${status}): unverified here; recheck source before relying on it.`,
    220,
  );
  return [header, readHint, reservedReceipt]
    .filter((line): line is string => line !== undefined)
    .join("\n");
}

const TASK_STATUS_BLOCKER_LINE = /^[ \t]*(?:[-*][ \t]+)?(?:\*\*)?Blocker(?:\*\*)?:[^\r\n]+/im;

export function compactTaskStatusSummary(summary: string | null): string | null {
  if (summary === null || Buffer.byteLength(summary, "utf8") <= 640) return summary;
  const bytes = Buffer.from(summary, "utf8");
  const blocker = TASK_STATUS_BLOCKER_LINE.exec(summary)?.[0].trim();
  let start = bytes.length - (blocker === undefined ? 384 : 224);
  while ((bytes[start]! & 0xc0) === 0x80) start++;
  const head = utf8Prefix(summary, 192).trimEnd();
  const tail = bytes.toString("utf8", start).trimStart();
  const excerpt = [
    head,
    "[Excerpt. For more, call task_status with includeFullTranscript: true.]",
    ...(blocker === undefined || head.includes(blocker) || tail.includes(blocker)
      ? []
      : [clipUtf8(blocker, 160)]),
    tail,
  ].join("\n");
  const verdict = parseReviewVerdict(summary);
  return verdict !== "unknown" && parseReviewVerdict(excerpt) !== verdict
    ? "Verdict: " + verdict.toUpperCase() + "\n" + excerpt
    : excerpt;
}

// Bound the final JSON and keep the latest distinct report ahead of older transcript text.
export function capTaskStatusForInline(
  result: OrchestratorMcpDelegateTaskResult,
  capBytes: number,
  summaryRunId = result.childRunId,
): OrchestratorMcpDelegateTaskResult | undefined {
  const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");
  const fits = (value: OrchestratorMcpDelegateTaskResult) => jsonBytes(value) <= capBytes;
  if (fits(result)) return result;

  const original = result.summary;
  const latest = result.latestTerminalSummary === original ? null : result.latestTerminalSummary;
  const where =
    result.childThreadId === null
      ? (result.link ?? "the child thread")
      : "childThreadId " + result.childThreadId;
  const hint = (runId: RunId | null, transferId: ContextTransferId | null) =>
    "[task_status truncated to the " +
    capBytes +
    "-byte inline budget. Read the full output" +
    (runId === null ? "" : " for run " + runId) +
    " with ec_thread_read on " +
    where +
    (transferId === null ? "" : " or resultContextTransferId " + transferId) +
    ".]";
  const originalHint = hint(summaryRunId, result.resultContextTransferId);
  const latestHint = hint(result.latestTerminalRunId, result.latestTerminalResultContextTransferId);
  const smaller = (body: string | null, pointer: string) =>
    body === null || jsonBytes(body) <= jsonBytes(pointer) ? body : pointer;

  let envelope = result;
  let receiptNote = "";
  const withReports = (summary: string | null, latestTerminalSummary: string | null) => ({
    ...envelope,
    summary: receiptNote === "" ? summary : [summary, receiptNote].filter(Boolean).join("\n"),
    latestTerminalSummary,
  });
  const reservedOriginal = smaller(original, originalHint);
  const reservedLatest = smaller(latest, latestHint);
  const receipt = result.receipt;
  if (
    receipt != null &&
    (receipt.files.length > 0 || receipt.checks.length > 0) &&
    !fits(withReports(reservedOriginal, latest))
  ) {
    envelope = { ...result, receipt: { ...receipt, files: [], checks: [] } };
    receiptNote =
      "[Receipt files and checks omitted from inline output. The durable receipt is unchanged. " +
      "Use ec_diff with receiptId for the saved patch, if available.]";
  }
  if (!fits(withReports(reservedOriginal, reservedLatest))) return undefined;

  const reports = [
    { field: "latestTerminalSummary", body: latest, reserved: reservedLatest, pointer: latestHint },
    { field: "summary", body: original, reserved: reservedOriginal, pointer: originalHint },
  ].flatMap(({ field, body, reserved, pointer }) => {
    if (body === null || body === reserved) return [];
    const verdict = parseReviewVerdict(body);
    return [
      {
        field: field === "summary" ? ("summary" as const) : ("latestTerminalSummary" as const),
        body,
        pointer,
        verdict: verdict === "unknown" ? "" : "Verdict: " + verdict.toUpperCase(),
        blocker: TASK_STATUS_BLOCKER_LINE.exec(body)?.[0].trim() ?? "",
        keyLines: [] as string[],
      },
    ];
  });
  const excerpts = { summary: reservedOriginal, latestTerminalSummary: reservedLatest };
  for (const report of reports) {
    const { field, verdict, pointer, keyLines } = report;
    if (verdict !== "" && fits(withReportsFor(field, [verdict, pointer].join("\n")))) {
      keyLines.push(verdict);
      excerpts[field] = [verdict, pointer].join("\n");
    }
  }
  for (const { field, blocker, pointer, keyLines } of reports) {
    const prefix = fittingPrefix(blocker, (value) =>
      fits(withReportsFor(field, [...keyLines, value, pointer].join("\n"))),
    );
    if (prefix !== "") {
      keyLines.push(prefix);
      excerpts[field] = [...keyLines, pointer].join("\n");
    }
  }
  for (const { field, body, pointer, blocker, verdict, keyLines } of reports) {
    if (fits(withReportsFor(field, body))) {
      excerpts[field] = body;
      continue;
    }
    const prose = body
      .split(/\r?\n/)
      .filter((line) => line.trim() !== blocker && line.trim() !== verdict)
      .join("\n");
    const prefix = fittingPrefix(prose, (value) =>
      fits(withReportsFor(field, [...keyLines, value, pointer].join("\n"))),
    );
    if (prefix !== "") excerpts[field] = [...keyLines, prefix, pointer].join("\n");
  }
  return withReports(excerpts.summary, excerpts.latestTerminalSummary);

  function withReportsFor(field: keyof typeof excerpts, candidate: string) {
    const next = { ...excerpts, [field]: candidate };
    return withReports(next.summary, next.latestTerminalSummary);
  }

  function fittingPrefix(value: string, accepts: (prefix: string) => boolean) {
    return utf8Prefix(
      value,
      longestFitting(1, Buffer.byteLength(value, "utf8"), (n) => accepts(utf8Prefix(value, n))),
    );
  }
}

export interface ReviewCheckoutSource {
  readonly itemId: string;
  readonly itemRoot?: string | undefined;
  readonly itemBase?: string | null | undefined;
  readonly environmentId: string;
  readonly handoffContext?: TeamDelegatedTaskContext | undefined;
}

export const encodeReviewReceiptId = Schema.encodeEffect(Schema.fromJsonString(Schema.String));
const encodeReviewCheckout = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);
const verifiedReviewFingerprint =
  /^review-v5:([a-f0-9]{64}):([a-f0-9]{40}|[a-f0-9]{64}):([a-f0-9]{64}):[a-f0-9]{64}$/;
export function reviewContentFingerprint(value: string | undefined) {
  if (value && verifiedReviewFingerprint.test(value)) return value.slice(0, value.lastIndexOf(":"));
  return value?.replace(/^review-v[34]:[a-f0-9]{64}:/, "review-v2:");
}

export function advancingReview(attempts: ReadonlyArray<ReviewDelegationAttemptRecord>) {
  const rounds = attempts
    .filter((attempt) => attempt.outcome !== "active" && attempt.outcome !== "cancelled")
    .sort((a, b) => a.timestampMs - b.timestampMs);
  const previous = rounds.at(-2);
  const latest = rounds.at(-1);
  const before = verifiedReviewFingerprint.exec(previous?.diffFingerprint ?? "");
  const after = verifiedReviewFingerprint.exec(latest?.diffFingerprint ?? "");
  return previous !== undefined &&
    latest !== undefined &&
    latest.outcome !== "crashed" &&
    previous.outcome === "completed_fail" &&
    previous.timestampMs < latest.timestampMs &&
    previous.timestampMs !== rounds.at(-3)?.timestampMs &&
    before !== null &&
    after !== null &&
    before[1] === after[1] &&
    before[2] === after[2] &&
    before[3] !== after[3] &&
    (latest.outcome === "completed_pass" ||
      (!!latest.failureDetail &&
        normalizeRootErrorSignature(latest.failureDetail) !==
          normalizeRootErrorSignature(previous.failureDetail ?? ""))) &&
    evaluateReviewDelegationRetryStreak(
      attempts.map((a) => ({ ...a, diffFingerprint: reviewContentFingerprint(a.diffFingerprint) })),
      {
        currentDiffFingerprint: reviewContentFingerprint(latest.diffFingerprint),
        enforcePassCap: false,
      },
    ).trippedReason === null
    ? ([previous, latest] as const)
    : undefined;
}

export type DelegatedPreinjectionOutcomeStatus = ContextPreinjectionStatus | "skipped";

export interface DelegatedPreinjectionOutcome {
  readonly status: DelegatedPreinjectionOutcomeStatus;
  readonly bytes: number;
  readonly inlineMaxBytes: number;
  readonly caps: DelegatedRootContextCaps | undefined;
  readonly truncatedByTurn1Budget: boolean;
}

export function resolveDelegatedContextInlineMaxBytes(input: {
  readonly explicitInlineMaxBytes?: number | undefined;
  readonly hasTeamScope: boolean;
  readonly turn1BudgetBytes?: number | undefined;
}): number {
  const baseCap = input.hasTeamScope
    ? DELEGATED_TEAM_STATE_DEFAULT_INLINE_MAX_BYTES
    : DELEGATED_ROOT_CONTEXT_MAX_BYTES;
  let effective = baseCap;
  if (input.explicitInlineMaxBytes !== undefined && Number.isFinite(input.explicitInlineMaxBytes)) {
    effective = Math.min(effective, Math.max(0, Math.floor(input.explicitInlineMaxBytes)));
  }
  if (input.turn1BudgetBytes !== undefined && Number.isFinite(input.turn1BudgetBytes)) {
    effective = Math.min(effective, Math.max(0, Math.floor(input.turn1BudgetBytes)));
  }
  return effective;
}

export function summarizeDelegatedPreinjectionOutcome(input: {
  readonly skipped: boolean;
  readonly selection: PreinjectedRootContextSelection | undefined;
  readonly boundedText: string | undefined;
  readonly fallbackInlineMaxBytes: number;
}): DelegatedPreinjectionOutcome {
  if (input.skipped) {
    return {
      status: "skipped",
      bytes: 0,
      inlineMaxBytes: input.fallbackInlineMaxBytes,
      caps: undefined,
      truncatedByTurn1Budget: false,
    };
  }
  const selection = input.selection;
  const rawStatus: ContextPreinjectionStatus =
    selection?.contextPreinjectionStatus ??
    (selection?.text !== undefined && selection.text.length > 0 ? "complete" : "missing");
  const boundedBytes =
    input.boundedText !== undefined && input.boundedText.length > 0
      ? utf8ByteLength(input.boundedText)
      : 0;
  const truncatedByTurn1Budget =
    selection?.text !== undefined &&
    selection.text.length > 0 &&
    input.boundedText !== selection.text;
  const status: DelegatedPreinjectionOutcomeStatus =
    rawStatus === "complete" && truncatedByTurn1Budget ? "partial" : rawStatus;
  return {
    status,
    bytes: boundedBytes,
    inlineMaxBytes: selection?.inlineMaxBytes ?? input.fallbackInlineMaxBytes,
    caps: selection?.caps,
    truncatedByTurn1Budget,
  };
}

export function buildDelegationPreinjectionSpanAttributes(
  outcome: DelegatedPreinjectionOutcome,
): Record<string, string | number | boolean> {
  return {
    "delegation.context_preinjection.status": outcome.status,
    "delegation.context_preinjection.bytes": outcome.bytes,
    "delegation.context_preinjection.inline_max_bytes": outcome.inlineMaxBytes,
    "delegation.context_preinjection.truncated_by_turn1_budget": outcome.truncatedByTurn1Budget,
    ...(outcome.caps === undefined
      ? {}
      : {
          "delegation.context_preinjection.agents_max_bytes": outcome.caps.agentsMaxBytes,
          "delegation.context_preinjection.skills_max_bytes": outcome.caps.skillsMaxBytes,
          "delegation.context_preinjection.lessons_max_bytes": outcome.caps.lessonsMaxBytes,
        }),
  };
}

export const DelegatedTaskBrief = RemoteDelegation.DelegatedTaskBrief;
export type DelegatedTaskBrief = typeof DelegatedTaskBrief.Type;
const DelegatedTaskBriefJson = Schema.fromJsonString(DelegatedTaskBrief);
const decodeDelegatedTaskBrief = Schema.decodeUnknownEffect(DelegatedTaskBriefJson);
const encodeDelegatedTaskBrief = Schema.encodeEffect(DelegatedTaskBriefJson);

const make = Effect.gen(function* () {
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const gitDriver = yield* GitVcsDriver.GitVcsDriver;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const layerFileSystem = yield* Effect.serviceOption(FileSystem.FileSystem);
  const layerPath = yield* Effect.serviceOption(Path.Path);
  const layerServerConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const layerProjectStore = yield* Effect.serviceOption(ProjectStore.ProjectStoreV2);
  const layerSimMemory = yield* Effect.serviceOption(SimMemoryService.SimMemoryService);
  const provideSimSelectionStorage = <A, E>(effect: Effect.Effect<A, E>) =>
    effect.pipe(
      (operation) =>
        Option.isSome(layerFileSystem)
          ? Effect.provideService(operation, FileSystem.FileSystem, layerFileSystem.value)
          : operation,
      (operation) =>
        Option.isSome(layerPath)
          ? Effect.provideService(operation, Path.Path, layerPath.value)
          : operation,
      (operation) =>
        Option.isSome(layerServerConfig)
          ? Effect.provideService(operation, ServerConfig.ServerConfig, layerServerConfig.value)
          : operation,
    );
  const layerHostEnvironmentProbe = yield* Effect.serviceOption(HostEnvironmentProbe);
  const rootContextLoader = createDelegatedRootContextLoader();
  const delegatedTaskContextByTaskId = new Map<NodeId, TeamDelegatedTaskContext>();
  const delegatedTaskBriefs = new Map<NodeId, DelegatedTaskBrief>();
  const digest = yield* Digest.Digest.pipe(Effect.provide(Digest.layerWebCrypto));
  const delegatedTaskBriefFile = Effect.fn("OrchestratorMcpService.delegatedTaskBriefFile")(
    function* (taskId: NodeId) {
      const fs = Option.orElse(
        yield* Effect.serviceOption(FileSystem.FileSystem),
        () => layerFileSystem,
      );
      const path = Option.orElse(yield* Effect.serviceOption(Path.Path), () => layerPath);
      const config = Option.orElse(
        yield* Effect.serviceOption(ServerConfig.ServerConfig),
        () => layerServerConfig,
      );
      if (Option.isNone(fs) || Option.isNone(path) || Option.isNone(config)) return undefined;
      const directory = path.value.join(config.value.stateDir, "delegated-task-briefs");
      const hash = yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(taskId));
      const file = path.value.join(directory, hash + ".json");
      return { fs: fs.value, file, directory };
    },
  );
  const readDelegatedTaskBrief = Effect.fn("OrchestratorMcpService.readDelegatedTaskBrief")(
    function* (taskId: NodeId) {
      const location = yield* delegatedTaskBriefFile(taskId);
      if (location === undefined) return delegatedTaskBriefs.get(taskId);
      const raw = yield* location.fs.readFileString(location.file).pipe(
        Effect.catchIf(
          (error) => error.reason._tag === "NotFound",
          () => Effect.undefined,
        ),
      );
      if (raw === undefined) return undefined;
      return yield* decodeDelegatedTaskBrief(raw);
    },
    Effect.mapError(() =>
      failure("orchestration_error", "Unable to read the delegated task brief."),
    ),
  );
  const historicalTaskIdentity = (
    brief: DelegatedTaskBrief | undefined,
    ownerRole: string | undefined,
    task: OrchestrationV2Subagent,
  ) =>
    task.assignedRole !== undefined
      ? delegatedRoleEvidence(task)
      : brief?.teammateId !== undefined
        ? {
            role: brief.resolvedSpecialistRole ?? agentTeamTeammateLane(brief.teammateId),
            prompt: undefined,
            title: undefined,
          }
        : {
            role: ownerRole,
            prompt: task.prompt,
            title: task.title ?? undefined,
          };
  const matchesInheritedResumeRole = (
    role: OrchestratorMcpDelegateTaskInput["role"],
    teammateId: string,
  ): boolean => {
    if (role === undefined || role === teammateId) return true;
    switch (role) {
      case "implementation":
        return teammateId === "coder";
      case "design":
        return teammateId === "designer";
      case "review":
        return teammateId === "reviewer";
      case "research":
        return teammateId === "researcher";
      case "test":
        return teammateId === "test-engineer";
      default:
        return false;
    }
  };
  const removeDelegatedTaskBrief = Effect.fn("OrchestratorMcpService.removeDelegatedTaskBrief")(
    function* (taskId: NodeId) {
      delegatedTaskBriefs.delete(taskId);
      const location = yield* delegatedTaskBriefFile(taskId);
      if (location !== undefined) yield* location.fs.remove(location.file, { force: true });
    },
  );
  const persistDelegatedTaskBrief = Effect.fn("OrchestratorMcpService.persistDelegatedTaskBrief")(
    function* (taskId: NodeId, metadata: DelegatedTaskBrief) {
      if (
        metadata.configuredRoleBrief === undefined &&
        metadata.teammateId === undefined &&
        metadata.resolvedSpecialistRole === undefined
      ) {
        return yield* removeDelegatedTaskBrief(taskId);
      }
      const location = yield* delegatedTaskBriefFile(taskId);
      if (location !== undefined) {
        const { fs, directory, file } = location;
        yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
        const temporary = yield* fs.makeTempFile({ directory, prefix: ".brief-" });
        yield* encodeDelegatedTaskBrief(metadata).pipe(
          Effect.flatMap((json) => fs.writeFileString(temporary, json)),
          Effect.andThen(fs.rename(temporary, file)),
          Effect.ensuring(fs.remove(temporary, { force: true }).pipe(Effect.ignore)),
        );
        delegatedTaskBriefs.delete(taskId);
      } else {
        delegatedTaskBriefs.set(taskId, metadata);
      }
    },
    Effect.mapError(() =>
      failure("orchestration_error", "Unable to save the delegated task brief."),
    ),
  );
  const executeReviewGit = (input: GitVcsDriver.ExecuteGitInput) =>
    gitDriver.execute({
      ...input,
      args: ["-c", "core.hooksPath=/dev/null", ...input.args],
      env: { ...input.env, GIT_NO_LAZY_FETCH: "1" },
    });

  const resolveReviewCommit = Effect.fn("OrchestratorMcpService.resolveReviewCommit")(function* (
    cwd: string,
    revision: string,
    operation = "OrchestratorMcpService.reviewCheckoutHead",
  ) {
    const out = yield* executeReviewGit({
      operation,
      allowNonZeroExit: true,
      cwd,
      args: ["rev-parse", "--verify", `${revision}^{commit}`],
    });
    const sha = out.stdout.trim();
    return out.exitCode === 0 &&
      !out.stdoutTruncated &&
      !out.stderrTruncated &&
      !out.stderr &&
      /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)
      ? sha
      : undefined;
  });

  const reviewGit = {
    execute: executeReviewGit,
    resolveCommit: Effect.fn("OrchestratorMcpService.resolveReviewDispatchCommit")(function* (
      input: GitVcsDriver.GitResolveCommitInput,
    ) {
      const commitSha = yield* resolveReviewCommit(
        input.cwd,
        input.revision,
        "OrchestratorMcpService.reviewDispatchCommit",
      );
      if (!commitSha)
        return yield* new GitReceiptError({ message: "Review commit is unavailable locally." });
      return { commitSha };
    }),
  };

  const reviewCheckoutIdentity = Effect.fn("OrchestratorMcpService.reviewCheckoutIdentity")(
    function* (source: ReviewCheckoutSource) {
      const baseline = source.handoffContext?.receiptGitBaseline;
      if (
        baseline?.state !== "captured" ||
        !baseline.directoryIdentity ||
        !(yield* matchesGitReceiptRootDirectory(baseline.root, {
          root: baseline.root,
          directoryIdentity: baseline.directoryIdentity,
        }))
      )
        return undefined;
      const checkout = yield* resolveDelegatedTaskGitWorktree(executeReviewGit, baseline.root);
      for (const expected of [baseline, source.handoffContext?.receiptWorktree]) {
        if (
          expected &&
          (expected.directoryIdentity !== checkout.directoryIdentity ||
            !sameGitReceiptDirectory(expected.root, checkout.root) ||
            !sameGitReceiptDirectory(expected.gitDir, checkout.gitDir) ||
            !sameGitReceiptDirectory(expected.commonDir, checkout.commonDir))
        )
          return undefined;
      }
      const origin = yield* executeReviewGit({
        operation: "OrchestratorMcpService.reviewCheckoutOrigin",
        cwd: checkout.root,
        args: ["config", "--null", "--get-all", "remote.origin.url"],
        allowNonZeroExit: true,
      });
      if (
        origin.stdoutTruncated ||
        origin.stderrTruncated ||
        origin.stderr ||
        origin.stdout.includes("\uFFFD") ||
        (origin.exitCode !== 0 && !(origin.exitCode === 1 && origin.stdout === ""))
      )
        return undefined;
      return yield* digest.digestHex(
        Digest.sha256,
        new TextEncoder().encode(
          yield* encodeReviewCheckout([
            source.environmentId,
            source.itemId,
            source.itemRoot ?? "",
            source.itemBase ?? "",
            checkout.root,
            checkout.gitDir,
            checkout.commonDir,
            checkout.directoryIdentity,
            origin.stdout,
          ]),
        ),
      );
    },
    recoverOptionalMcpOperation({
      operation: "review_checkout_identity",
      category: "review_checkout",
      remediation: "Verify git checkout access and origin metadata before retrying review handoff.",
    }),
  );

  const resolveTeamScopeResult = Effect.fn("OrchestratorMcpService.resolveTeamScopeResult")(
    function* (
      threadId: ThreadId,
      options?: { readonly strict?: boolean; readonly knownTeamThreadId?: ThreadId },
    ) {
      const callServerConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);
      const callFileSystem = yield* Effect.serviceOption(FileSystem.FileSystem);
      const callPath = yield* Effect.serviceOption(Path.Path);
      const configService = Option.orElse(callServerConfig, () => layerServerConfig);
      const fsService = Option.orElse(callFileSystem, () => layerFileSystem);
      const pathService = Option.orElse(callPath, () => layerPath);
      if (Option.isNone(configService) || Option.isNone(fsService) || Option.isNone(pathService)) {
        return Option.none<{
          readonly scope: TeamScratchpadScope;
          readonly provide: <A, E>(
            effect: Effect.Effect<
              A,
              E,
              | ServerConfig.ServerConfig
              | FileSystem.FileSystem
              | Path.Path
              | ThreadManagementService.ThreadManagementService
            >,
          ) => Effect.Effect<A, E>;
        }>();
      }
      const provide = <A, E>(
        effect: Effect.Effect<
          A,
          E,
          | ServerConfig.ServerConfig
          | FileSystem.FileSystem
          | Path.Path
          | ThreadManagementService.ThreadManagementService
        >,
      ): Effect.Effect<A, E> =>
        effect.pipe(
          Effect.provideService(ServerConfig.ServerConfig, configService.value),
          Effect.provideService(FileSystem.FileSystem, fsService.value),
          Effect.provideService(Path.Path, pathService.value),
          Effect.provideService(ThreadManagementService.ThreadManagementService, threadManagement),
        );
      return yield* provide(
        Effect.gen(function* () {
          const teamThreadId =
            options?.knownTeamThreadId ?? (yield* resolveTeamThreadId(threadId, options));
          if (teamThreadId === null) return Option.none();
          const scope = yield* teamScratchpadScope(teamThreadId);
          return Option.some({ scope, provide });
        }),
      );
    },
  );

  const resolveTeamScopeOption = (threadId: ThreadId) =>
    resolveTeamScopeResult(threadId).pipe(Effect.catchCause(() => Effect.succeedNone));

  const resolveDelegationTeamScope = (threadId: ThreadId, strict: boolean) =>
    strict
      ? resolveTeamScopeResult(threadId, { strict: true }).pipe(
          Effect.mapError(delegationBudgetReadFailure),
        )
      : resolveTeamScopeOption(threadId);

  /**
   * The workspace root a thread is bound to, resolved the way workspace tools resolve the
   * caller root: the thread's own worktree, then the earliest run that bound a root at
   * launch, then the nearest bound ancestor in its lineage.
   */
  const resolveThreadBoundWorkspaceRoot = Effect.fn(
    "OrchestratorMcpService.resolveThreadBoundWorkspaceRoot",
  )(function* (
    initialThread: Pick<
      OrchestrationV2ThreadShell,
      "id" | "projectId" | "worktreePath" | "lineage" | "delegatedFrom" | "deletedAt"
    >,
  ) {
    const pathService = Option.orElse(yield* Effect.serviceOption(Path.Path), () => layerPath);
    const pathSep = Option.getOrUndefined(pathService)?.sep;
    let shell = initialThread;
    const visited = new Set<ThreadId>([shell.id]);
    for (let depth = 0; depth <= MAX_LINEAGE_DEPTH; depth += 1) {
      if (shell.deletedAt != null) break;
      if (typeof shell.worktreePath === "string" && shell.worktreePath.length > 0) {
        const records =
          depth === 0 && pathSep !== undefined
            ? yield* threadManagement
                .getProjectThreadRecords({ projectId: shell.projectId, threadId: shell.id }, [
                  "runs",
                ])
                .pipe(
                  recoverOptionalMcpOperationWithFallback(
                    {
                      operation: "resolve_thread_bound_workspace_root.read_worktree_runs",
                      category: "thread_read",
                      remediation:
                        "Check thread run storage; lesson root binding was omitted for this worktree lookup.",
                    },
                    () => null,
                  ),
                )
            : null;
        const run = Array.isArray(records?.runs)
          ? earliestWorkspacePreparedRun(records.runs)
          : undefined;
        const binding = run?.lessonRootBinding;
        return {
          root: shell.worktreePath,
          lessonRootBinding:
            pathSep !== undefined &&
            run?.workspacePreparation?.type === "worktree" &&
            binding?.projectId === initialThread.projectId &&
            exactLessonRootPath(binding.root, pathSep) ===
              exactLessonRootPath(shell.worktreePath, pathSep)
              ? binding
              : undefined,
        };
      }
      const records = yield* threadManagement
        .getProjectThreadRecords({ projectId: shell.projectId, threadId: shell.id }, ["runs"])
        .pipe(
          recoverOptionalMcpOperationWithFallback(
            {
              operation: "resolve_thread_bound_workspace_root.read_runs",
              category: "thread_read",
              remediation:
                "Check thread run storage; launch workspace root lookup fell back to lineage.",
            },
            () => null,
          ),
        );
      if (records !== null && Array.isArray(records.runs)) {
        const run = earliestRootRun(records.runs);
        if (run?.workspacePreparation?.type === "root") {
          const literal = run.workspacePreparation.root;
          const root = literal?.trim();
          const binding =
            earliestWorkspacePreparedRun(records.runs) === run ? run.lessonRootBinding : undefined;
          return {
            root: root && isAbsolutePath(root) ? literal : undefined,
            lessonRootBinding:
              depth === 0 &&
              binding?.projectId === initialThread.projectId &&
              (literal === undefined || (root && isAbsolutePath(root) && literal === binding.root))
                ? binding
                : undefined,
          };
        }
      }
      if (depth === MAX_LINEAGE_DEPTH) break;
      const parentId =
        shell.lineage?.relationshipToParent === "subagent"
          ? (shell.lineage.parentThreadId ?? null)
          : (shell.delegatedFrom?.threadId ?? null);
      if (parentId === null || visited.has(parentId)) break;
      visited.add(parentId);
      const parentShell = yield* threadManagement.getThreadShell(parentId).pipe(
        recoverOptionalMcpOperationWithFallback(
          {
            operation: "resolve_thread_bound_workspace_root.read_parent_shell",
            category: "thread_read",
            remediation:
              "Check parent thread lookup; workspace root lineage traversal stopped early.",
          },
          () => null,
        ),
      );
      if (parentShell === null || parentShell.deletedAt != null) break;
      shell = parentShell;
    }
    return undefined;
  });

  const resolveDelegatedTaskTarget = Effect.fn(
    "OrchestratorMcpService.resolveDelegatedTaskTargetRoot",
  )(function* (
    parentThread: Pick<
      OrchestrationV2ThreadShell,
      "id" | "projectId" | "worktreePath" | "lineage" | "delegatedFrom" | "deletedAt"
    >,
    taskText: string,
    options?: {
      readonly pinnedRoot?: string | null | undefined;
      readonly allowHomeFallback?: boolean | undefined;
    },
  ) {
    const pinned = options?.pinnedRoot;
    if (pinned && isAbsolutePath(pinned.trim())) {
      return { root: pinned.trim(), literalRoot: pinned, lessonRootBinding: undefined };
    }
    const projectLookup = yield* projects.getById(parentThread.projectId).pipe(
      Effect.map((option) => ({ resolved: true as const, project: Option.getOrUndefined(option) })),
      recoverOptionalMcpOperationWithFallback(
        {
          operation: "resolve_delegated_task_target.read_project",
          category: "project_read",
          remediation:
            "Check project storage; project workspace root and home fallback were omitted for this lookup.",
        },
        () => ({ resolved: false as const, project: undefined }),
      ),
    );
    const project = projectLookup.project;
    const settings = yield* serverSettings.getSettings.pipe(
      recoverOptionalMcpOperation({
        operation: "resolve_delegated_task_target.read_settings",
        category: "settings_read",
        remediation:
          "Check server settings storage; additional workspace roots were omitted for this lookup.",
      }),
    );
    const bound = yield* resolveThreadBoundWorkspaceRoot(parentThread);
    const homeRoot = yield* HostProcess.HomeDirectory.pipe(
      recoverOptionalMcpOperation({
        operation: "resolve_delegated_task_target.read_home_directory",
        category: "host_environment",
        remediation: "Verify host HOME/USERPROFILE environment variables for home-root fallback.",
      }),
    );
    const literalRoot = selectWorkspaceRoot({
      task: taskText,
      worktreeRoot: parentThread.worktreePath,
      boundRoot: bound?.root,
      projectRoot: project?.workspaceRoot,
      additionalRoots:
        settings === undefined
          ? undefined
          : resolveProjectSettings(settings, parentThread.projectId, project).settings
              .additionalWorkspaceRoots,
      homeRoot,
      allowHomeFallback: Boolean(options?.allowHomeFallback && projectLookup.resolved),
    });
    const proof = bound?.lessonRootBinding;
    const defaultRoot = bound?.root ?? project?.workspaceRoot;
    const lessonRootBinding = literalRoot === defaultRoot ? proof : undefined;
    return { root: literalRoot?.trim(), literalRoot, lessonRootBinding };
  });

  const resolveDelegatedTaskTargetRoot = (...args: Parameters<typeof resolveDelegatedTaskTarget>) =>
    resolveDelegatedTaskTarget(...args).pipe(Effect.map((target) => target.root));

  const resolveFreshPrimarySharedCheckpointRoot = Effect.fn(
    "OrchestratorMcpService.resolveFreshPrimarySharedCheckpointRoot",
  )(function* (input: {
    readonly parentThread: Pick<
      OrchestrationV2ThreadShell,
      "id" | "projectId" | "worktreePath" | "lineage" | "delegatedFrom" | "deletedAt"
    > & { readonly forkedFrom?: OrchestrationV2ThreadShell["forkedFrom"] | undefined };
    readonly taskText: string;
    readonly isolation: OrchestratorMcpDelegateTaskInput["isolation"];
    readonly resumed: boolean;
    readonly reusedWorktree: boolean;
    readonly hasWorktreeStrategy?: boolean | undefined;
    readonly capturedRoot?: string | undefined;
  }) {
    const isEligibleTopLevelParent = (
      thread: Pick<
        OrchestrationV2ThreadShell,
        "worktreePath" | "lineage" | "delegatedFrom" | "deletedAt"
      > & { readonly forkedFrom?: OrchestrationV2ThreadShell["forkedFrom"] | undefined },
    ) =>
      thread.deletedAt == null &&
      thread.delegatedFrom == null &&
      thread.forkedFrom == null &&
      thread.lineage != null &&
      thread.lineage.parentThreadId == null &&
      thread.lineage.relationshipToParent == null &&
      thread.lineage.sideChat !== true &&
      (thread.worktreePath == null || thread.worktreePath.trim().length === 0);

    if (
      input.resumed ||
      input.reusedWorktree ||
      input.isolation === "worktree" ||
      input.hasWorktreeStrategy === true ||
      !isEligibleTopLevelParent(input.parentThread)
    ) {
      return undefined;
    }

    const projectOption = yield* projects
      .getById(input.parentThread.projectId)
      .pipe(Effect.catchCause(() => Effect.succeedNone));
    if (Option.isNone(projectOption)) return undefined;
    const project = projectOption.value;
    if (project.id !== input.parentThread.projectId) return undefined;
    const projectRoot = project.workspaceRoot?.trim();
    if (!projectRoot || !isAbsolutePath(projectRoot)) return undefined;
    const normalizedProjectKey = normalizeProjectPathForComparison(projectRoot);

    const settings = yield* serverSettings.getSettings.pipe(
      recoverOptionalMcpOperation({
        operation: "resolve_checkpoint_shared_root.read_settings",
        category: "settings_read",
        remediation: "Verify server settings availability before reusing shared checkpoint roots.",
      }),
    );
    if (settings === undefined) return undefined;

    const records = yield* threadManagement
      .getProjectThreadRecords(
        { projectId: input.parentThread.projectId, threadId: input.parentThread.id },
        ["runs"],
      )
      .pipe(Effect.catchCause(() => Effect.succeed(null)));
    if (
      records === null ||
      records.thread == null ||
      records.thread.id !== input.parentThread.id ||
      records.thread.projectId !== input.parentThread.projectId ||
      !isEligibleTopLevelParent(records.thread) ||
      !Array.isArray(records.runs)
    ) {
      return undefined;
    }

    for (const run of records.runs) {
      if (
        run.worktreeBindingProjectId != null ||
        run.preparedWorktreeRepository != null ||
        run.preparedWorktreeRoot != null ||
        run.preparedWorktreeBranch != null
      ) {
        return undefined;
      }
      if (run.lessonRootBinding !== undefined) {
        const bindingRoot = run.lessonRootBinding.root?.trim();
        if (
          run.lessonRootBinding.projectId !== input.parentThread.projectId ||
          !bindingRoot ||
          !isAbsolutePath(bindingRoot) ||
          normalizeProjectPathForComparison(bindingRoot) !== normalizedProjectKey
        ) {
          return undefined;
        }
      }
      const prep = run.workspacePreparation;
      if (prep !== undefined) {
        if (prep.type !== "root") return undefined;
        if (prep.root !== undefined) {
          const prepRoot = typeof prep.root === "string" ? prep.root.trim() : "";
          if (
            !prepRoot ||
            !isAbsolutePath(prepRoot) ||
            normalizeProjectPathForComparison(prepRoot) !== normalizedProjectKey
          ) {
            return undefined;
          }
        }
      }
    }

    const additionalRoots = resolveProjectSettings(settings, input.parentThread.projectId, project)
      .settings.additionalWorkspaceRoots;
    const selectedRoot = selectWorkspaceRoot({
      task: input.taskText,
      projectRoot,
      additionalRoots,
      allowHomeFallback: false,
    })?.trim();
    if (
      !selectedRoot ||
      !isAbsolutePath(selectedRoot) ||
      normalizeProjectPathForComparison(selectedRoot) !== normalizedProjectKey
    ) {
      return undefined;
    }

    if (input.capturedRoot !== undefined) {
      const captured = input.capturedRoot.trim();
      if (
        !captured ||
        !isAbsolutePath(captured) ||
        normalizeProjectPathForComparison(captured) !== normalizedProjectKey
      ) {
        return undefined;
      }
    }

    return normalizeProjectPathForDispatch(projectRoot);
  });

  const loadChildWorkspace = Effect.fn("OrchestratorMcpService.loadChildWorkspace")(function* (
    parentThread: Pick<
      OrchestrationV2ThreadShell,
      "id" | "projectId" | "worktreePath" | "lineage" | "delegatedFrom" | "deletedAt"
    >,
    taskText: string,
    options?: {
      readonly pinnedRoot?: string | null | undefined;
      readonly resumed?: boolean | undefined;
      readonly role?: string | undefined;
      readonly delegatedRole?: string | undefined;
      readonly teamScope?: TeamScratchpadScope | undefined;
      readonly usageSaver?: UsageSaverSettings | undefined;
      readonly contextWindowTokens?: number | null | undefined;
      readonly inlineMaxBytes?: number | undefined;
      readonly providerInstanceId?: ProviderInstanceId | undefined;
      readonly model?: string | undefined;
      readonly domain?: SimMemoryDomain | undefined;
      readonly pinnedLessonRootBinding?: OrchestrationV2Run["lessonRootBinding"];
      readonly activeChecklistItemId?: string | undefined;
    },
  ) {
    const callFileSystem = yield* Effect.serviceOption(FileSystem.FileSystem);
    const callPath = yield* Effect.serviceOption(Path.Path);
    const callServerConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);
    const callProjectStore = yield* Effect.serviceOption(ProjectStore.ProjectStoreV2);
    const fsService = Option.orElse(callFileSystem, () => layerFileSystem);
    const pathService = Option.orElse(callPath, () => layerPath);
    const configService = Option.orElse(callServerConfig, () => layerServerConfig);
    const storeService = Option.orElse(callProjectStore, () => layerProjectStore);
    const effectiveInlineMaxBytes = resolveDelegatedContextInlineMaxBytes({
      explicitInlineMaxBytes: options?.inlineMaxBytes,
      hasTeamScope: options?.teamScope !== undefined,
    });
    const missingSelection: PreinjectedRootContextSelection = {
      text: undefined,
      selectedSimMemory: [],
      contextPreinjectionStatus: "missing",
      inlineMaxBytes: effectiveInlineMaxBytes,
      bytes: 0,
    };
    const failedSelection: PreinjectedRootContextSelection = {
      text: undefined,
      selectedSimMemory: [],
      contextPreinjectionStatus: "failed",
      inlineMaxBytes: effectiveInlineMaxBytes,
      bytes: 0,
    };
    if (Option.isNone(fsService) || Option.isNone(pathService)) return missingSelection;

    // The agent's home directory may feed preinjected context only when the
    // thread has no attached workspace at all, and never for git base SHAs.
    const { literalRoot, lessonRootBinding } = yield* resolveDelegatedTaskTarget(
      parentThread,
      taskText,
      {
        pinnedRoot: options?.pinnedRoot,
        allowHomeFallback: true,
      },
    );
    if (literalRoot === undefined) return missingSelection;
    const effectiveBinding = options?.resumed
      ? undefined
      : (lessonRootBinding ?? options?.pinnedLessonRootBinding);
    const normalizedRole = normalizeDelegatedOwnerRole(
      options?.delegatedRole ?? options?.role,
      taskText,
    )?.toLowerCase();
    return yield* loadPreinjectedRootContextWithSelection(rootContextLoader, {
      root: pathService.value.isAbsolute(literalRoot) ? literalRoot : literalRoot.trim(),
      lessonRootBinding: effectiveBinding,
      activeChecklistItemId: options?.activeChecklistItemId,
      ...(options?.providerInstanceId === undefined
        ? {}
        : { providerInstanceId: options.providerInstanceId }),
      model: options?.model,
      domain: options?.domain ?? inferSimMemoryDomain({ task: taskText, role: normalizedRole }),
      task: taskText,
      role: isLessonRole(normalizedRole) ? normalizedRole : undefined,
      ...(options?.delegatedRole === undefined ? {} : { delegatedRole: options.delegatedRole }),
      ...(options?.teamScope === undefined
        ? {}
        : { teamScope: options.teamScope, omitEmptyTeamState: true, skipTelemetry: true }),
      ...(options?.usageSaver === undefined ? {} : { usageSaver: options.usageSaver }),
      ...(options?.contextWindowTokens === undefined
        ? {}
        : { contextWindowTokens: options.contextWindowTokens }),
      ...(options?.inlineMaxBytes === undefined ? {} : { inlineMaxBytes: effectiveInlineMaxBytes }),
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fsService.value),
      Effect.provideService(Path.Path, pathService.value),
      (effect) =>
        Option.isSome(configService)
          ? Effect.provideService(effect, ServerConfig.ServerConfig, configService.value)
          : effect,
      (effect) =>
        Option.isSome(storeService)
          ? Effect.provideService(effect, ProjectStore.ProjectStoreV2, storeService.value)
          : effect,
      (effect) =>
        Option.isSome(layerSimMemory)
          ? Effect.provideService(effect, SimMemoryService.SimMemoryService, layerSimMemory.value)
          : effect,
      recoverOptionalMcpOperationWithFallback(
        {
          operation: "load_child_workspace_context",
          category: "root_context",
          remediation:
            "Check workspace root readability and team scratchpad files; child will read files on demand.",
        },
        () => failedSelection,
      ),
    );
  });

  // The host block leads so Turn-1 bounding can keep it intact while trimming the workspace.
  const loadChildRootContext = Effect.fn("OrchestratorMcpService.loadChildRootContext")(function* (
    parentThread: Parameters<typeof loadChildWorkspace>[0],
    taskText: string,
    options?: Parameters<typeof loadChildWorkspace>[2],
  ) {
    const hostEnvironmentXml =
      Option.isNone(layerHostEnvironmentProbe) || hasHostEnvironmentTag(taskText)
        ? undefined
        : yield* layerHostEnvironmentProbe.value.getFormattedXml().pipe(
            recoverOptionalMcpOperation({
              operation: "load_child_root_context.host_environment_probe",
              category: "host_environment",
              remediation:
                "Inspect host environment probe availability; child will proceed without preinjected host XML.",
            }),
          );
    const workspaceContext = yield* loadChildWorkspace(parentThread, taskText, options);
    if (!hostEnvironmentXml) return workspaceContext;
    if (workspaceContext.text === undefined) {
      return {
        ...workspaceContext,
        text: hostEnvironmentXml,
        bytes: utf8ByteLength(hostEnvironmentXml),
      };
    }
    const prefix = `${hostEnvironmentXml}\n\n`;
    const combinedText = prefix + workspaceContext.text;
    const shiftedSpans = workspaceContext.selectedSimMemorySpans?.map((span) => ({
      ...span,
      startOffset: span.startOffset + prefix.length,
      endOffset: span.endOffset + prefix.length,
    }));
    return {
      ...workspaceContext,
      text: combinedText,
      bytes: utf8ByteLength(combinedText),
      ...(shiftedSpans === undefined ? {} : { selectedSimMemorySpans: shiftedSpans }),
    };
  });

  const loadDelegatedTaskContext = Effect.fn("OrchestratorMcpService.loadDelegatedTaskContext")(
    function* (parentThreadId: ThreadId, taskId: NodeId) {
      const cached = delegatedTaskContextByTaskId.get(taskId);
      if (cached !== undefined && cached.receiptGitBaseline?.state !== "pending") return cached;
      const store = yield* resolveTeamScopeOption(parentThreadId);
      if (Option.isNone(store)) return cached;
      const persisted = yield* store.value
        .provide(
          withTeamDelegatedTaskRegistration(
            store.value.scope,
            readTeamDelegatedTaskContext(store.value.scope, taskId),
          ),
        )
        .pipe(
          recoverOptionalMcpOperation({
            operation: "load_delegated_task_context.read_persisted",
            category: "team_context",
            remediation:
              "Inspect delegated task context storage; cached context was used when available.",
          }),
        );
      if (persisted !== undefined) {
        delegatedTaskContextByTaskId.set(taskId, persisted);
      }
      return persisted ?? cached;
    },
  );

  const readDelegatedTaskContextUnlocked = Effect.fn(
    "OrchestratorMcpService.readDelegatedTaskContextUnlocked",
  )(function* (store: Effect.Success<ReturnType<typeof resolveTeamScopeOption>>, taskId: NodeId) {
    const cached = delegatedTaskContextByTaskId.get(taskId);
    if (cached !== undefined) return cached;
    if (Option.isNone(store)) return undefined;
    const { scope, provide } = store.value;
    const context = yield* provide(readTeamDelegatedTaskContext(scope, taskId));
    if (context !== undefined) delegatedTaskContextByTaskId.set(taskId, context);
    return context;
  });

  const loadDelegationBudgetContexts = Effect.fn(
    "OrchestratorMcpService.loadDelegationBudgetContexts",
  )(function* ({
    scope,
    provide,
  }: Option.Option.Value<Effect.Success<ReturnType<typeof resolveTeamScopeOption>>>) {
    const contexts = yield* provide(readTeamDelegatedTaskBudgetHistory(scope)).pipe(
      Effect.mapError(delegationBudgetReadFailure),
    );
    return new Map(contexts.map((context) => [context.taskId, context]));
  });

  const readDelegationChecklist = ({
    scope,
    provide,
  }: Option.Option.Value<Effect.Success<ReturnType<typeof resolveTeamScopeOption>>>) =>
    provide(readTeamChecklist(scope, { strict: true })).pipe(
      Effect.mapError(delegationBudgetReadFailure),
    );

  const authorizedHandoffRoot = Effect.fn("OrchestratorMcpService.authorizedHandoffRoot")(
    function* (
      scope: McpInvocationScope,
      task: OrchestrationV2Subagent | undefined,
      context: TeamDelegatedTaskContext | undefined,
      root: string | undefined,
      item: ReviewItem | undefined,
    ) {
      if (
        !root ||
        !isAbsolutePath(root) ||
        root.split(/[\\/]/u).includes("..") ||
        !scope.thread ||
        !task ||
        task.status !== "completed" ||
        task.threadId !== scope.thread.threadId ||
        task.origin !== "app_owned" ||
        task.remoteChild ||
        (item?.root && !sameGitReceiptDirectory(root, item.root))
      )
        return false;
      const parent = yield* threadManagement.getThreadShell(task.threadId);
      if (
        !parent ||
        parent.deletedAt != null ||
        !isLiveCallerShell(parent, scope.thread.providerInstanceId)
      )
        return false;
      if (task.childThreadId) {
        const child = yield* threadManagement.getThreadShell(task.childThreadId);
        if (
          !child ||
          child.deletedAt != null ||
          child.lineage?.parentThreadId !== parent.id ||
          child.lineage.relationshipToParent !== "subagent"
        )
          return false;
        if (
          context?.registrationState === "bound" &&
          context.taskId === task.id &&
          context.childThreadId === child.id &&
          classifyChecklistReview({
            ownerRole: task.assignedRole ?? context.ownerRole,
            task: task.prompt,
            title: task.title,
          }).isImplementation &&
          context.receiptGitBaseline?.state === "captured" &&
          child.worktreePath &&
          sameGitReceiptDirectory(context.receiptGitBaseline.root, root) &&
          sameGitReceiptDirectory(child.worktreePath, root)
        )
          return true;
      }
      const selected = yield* resolveDelegatedTaskTargetRoot(parent, root);
      return !!selected && sameGitReceiptDirectory(selected, root);
    },
    Effect.catchCause(() => Effect.succeed(false)),
  );

  const receiptFingerprint = Effect.fn("OrchestratorMcpService.receiptFingerprint")(
    function* (
      scope: McpInvocationScope,
      item: ReviewItem,
      record: ReviewReceipt,
      task: OrchestrationV2Subagent | undefined,
      context: TeamDelegatedTaskContext | undefined,
    ) {
      const { receipt, patchFile, patchSha256, terminalKey } = record;
      const baseline = context?.receiptGitBaseline;
      if (
        !task?.childThreadId ||
        task.id !== receipt.taskId ||
        context?.registrationState !== "bound" ||
        context.taskId !== task.id ||
        context.childThreadId !== task.childThreadId ||
        receipt.childThreadId !== task.childThreadId ||
        context.checklistItemId !== item.id ||
        receipt.checklistItemId !== item.id ||
        !terminalKey ||
        terminalKey !== context.receiptFinalizedKey ||
        !patchFile ||
        !patchSha256 ||
        !record.exactFiles?.length ||
        !record.exactFiles.some((file) => !isDelegatedReceiptExempt(file)) ||
        findOutOfScopeReceiptFiles(
          record.exactFiles.filter((file) => !isDelegatedReceiptExempt(file)),
          item.files ?? [],
          receipt.root,
        ).length ||
        !classifyChecklistReview({
          ownerRole: task.assignedRole ?? context.ownerRole,
          task: task.prompt,
          title: task.title,
        }).isImplementation ||
        baseline?.state !== "captured" ||
        !baseline.directoryIdentity ||
        baseline.entries.length ||
        baseline.ignoredTruncated ||
        baseline.head !== receipt.baseSha ||
        (item.baseSha && item.baseSha !== baseline.head) ||
        !sameGitReceiptDirectory(receipt.root, baseline.root) ||
        !(yield* authorizedHandoffRoot(scope, task, context, baseline.root, item))
      )
        return undefined;
      const checkout = yield* reviewCheckoutIdentity({
        environmentId: scope.environmentId,
        itemId: item.id,
        itemRoot: item.root,
        itemBase: item.baseSha,
        handoffContext: context,
      });
      if (
        !checkout ||
        (yield* resolveReviewCommit(baseline.root, item.baseSha ?? "HEAD")) !== baseline.head
      )
        return undefined;
      const binding = yield* digest.digestHex(
        Digest.sha256,
        new TextEncoder().encode(yield* encodeReviewCheckout([task.id, receipt.id, terminalKey])),
      );
      return `review-v5:${checkout}:${baseline.head}:${patchSha256}:${binding}`;
    },
    recoverOptionalMcpOperation({
      operation: "receipt_fingerprint",
      category: "review_checkout",
      remediation:
        "Verify git checkout state and saved receipt patch before computing review diff fingerprint.",
    }),
  );

  return {
    layerFileSystem,
    layerPath,
    layerServerConfig,
    layerProjectStore,
    layerSimMemory,
    provideSimSelectionStorage,
    rootContextLoader,
    delegatedTaskContextByTaskId,
    delegatedTaskBriefs,
    digest,
    delegatedTaskBriefFile,
    readDelegatedTaskBrief,
    historicalTaskIdentity,
    matchesInheritedResumeRole,
    removeDelegatedTaskBrief,
    persistDelegatedTaskBrief,
    executeReviewGit,
    resolveReviewCommit,
    reviewGit,
    reviewCheckoutIdentity,
    resolveTeamScopeResult,
    resolveTeamScopeOption,
    resolveDelegationTeamScope,
    resolveThreadBoundWorkspaceRoot,
    resolveDelegatedTaskTarget,
    resolveDelegatedTaskTargetRoot,
    resolveFreshPrimarySharedCheckpointRoot,
    loadChildWorkspace,
    loadChildRootContext,
    loadDelegatedTaskContext,
    readDelegatedTaskContextUnlocked,
    loadDelegationBudgetContexts,
    readDelegationChecklist,
    authorizedHandoffRoot,
    receiptFingerprint,
  };
});

export type OrchestratorContextServiceShape = Effect.Success<typeof make>;

export class OrchestratorContextService extends Context.Service<
  OrchestratorContextService,
  OrchestratorContextServiceShape
>()("ec/mcp/OrchestratorContextService") {}

export const layer: Layer.Layer<
  OrchestratorContextService,
  never,
  | ThreadManagementService.ThreadManagementService
  | ProjectService.ProjectService
  | GitVcsDriver.GitVcsDriver
  | ServerSettings.ServerSettingsService
> = Layer.effect(OrchestratorContextService, make);
