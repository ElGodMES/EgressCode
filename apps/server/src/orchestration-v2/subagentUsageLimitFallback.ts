import type {
  AgentRole,
  AgentRoleAssignments,
  ModelSelection,
  OrchestrationV2AppThread,
  OrchestrationV2Run,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2Subagent,
  OrchestrationV2TurnItem,
  ProjectId,
  ServerProvider,
  ServerSettings,
} from "@egresscode/contracts";
import {
  hasAgentTeamLeadPreamble,
  sanitizeModelSelectionOptions,
} from "@egresscode/shared/agentTeamSend";
import { latestRootProviderFailure } from "@egresscode/shared/orchestrationV2ThreadError";
import { resolveProjectSettings } from "@egresscode/shared/projectSettings";
import {
  canAutomaticallySubstituteProvider,
  createUsageLimitCircuitBreaker,
  isUsageLimitAlternateEligible,
  type UsageLimitCircuitBreaker,
} from "@egresscode/shared/usageLimits";
import * as DateTime from "effect/DateTime";

import {
  delegatedRoleFromPrompt,
  findDelegatedRole,
  findLegacyDelegatedRole,
  PREINJECTED_ROOT_CONTEXT_GUIDANCE,
  PREINJECTED_STANDING_CHILD_PREAMBLE,
  READ_ONLY_PREINJECTED_STANDING_CHILD_PREAMBLE,
  READ_ONLY_STANDING_CHILD_PREAMBLE,
  STANDING_CHILD_PREAMBLE,
  stripLeadingHostEnvironment,
} from "../mcp/delegatedTaskModes.ts";
import type { ProjectionLimitRecoveryCandidate } from "./ProjectionStore.ts";

const TEAM_ROLE_PATTERN = /^(?:Brief\s*:\s*)?Team\s+([A-Za-z0-9_-]+)\b/i;
const LEADING_ROLE_HEADER_PATTERN =
  /^(?:Brief\s*:\s*)?(?:\[([A-Za-z0-9_-]+)\]|([A-Za-z0-9_-]+)\s*[:—-])/i;
const SHORT_BURST_BACKOFF_MS = 45_000;
const SHORT_BURST_MAX_RESET_WINDOW_MS = 60_000;
const TRANSIENT_RATE_LIMIT_PATTERN =
  /\b(?:429|too\s+many\s+requests|rate[\s_-]*limit(?:ed|s)?|requests?\s+per\s+minute|tokens?\s+per\s+minute|overloaded|try\s+again\s+in\s+(?:a\s+few\s+seconds|\d+\s*(?:s|sec|secs|seconds?)))\b/i;

function resolveShortBurstBackoffUntilMs(input: {
  readonly blockedRun: OrchestrationV2Run;
  readonly failure: NonNullable<ReturnType<typeof latestRootProviderFailure>>;
  readonly targetInstanceId: ModelSelection["instanceId"];
  readonly nowMs: number;
}): number | undefined {
  if (input.targetInstanceId === input.blockedRun.modelSelection.instanceId) {
    return undefined;
  }
  const failedAtMs = DateTime.toEpochMillis(
    input.blockedRun.completedAt ?? input.blockedRun.startedAt ?? input.blockedRun.requestedAt,
  );
  const resetMs = input.failure.resetAt != null ? Date.parse(input.failure.resetAt) : Number.NaN;
  let backoffUntilMs: number | undefined;
  if (Number.isFinite(resetMs)) {
    if (resetMs > failedAtMs && resetMs - failedAtMs <= SHORT_BURST_MAX_RESET_WINDOW_MS) {
      backoffUntilMs = resetMs;
    }
  } else if (
    input.failure.retryable === true ||
    TRANSIENT_RATE_LIMIT_PATTERN.test(`${input.failure.code ?? ""} ${input.failure.message}`)
  ) {
    backoffUntilMs = failedAtMs + SHORT_BURST_BACKOFF_MS;
  }
  return backoffUntilMs !== undefined && backoffUntilMs > input.nowMs ? backoffUntilMs : undefined;
}

const usageLimitBreakers = new WeakMap<object, UsageLimitCircuitBreaker>();

export function usageLimitBreakerFor(scopeKey: object): UsageLimitCircuitBreaker {
  let breaker = usageLimitBreakers.get(scopeKey);
  if (breaker === undefined) {
    breaker = createUsageLimitCircuitBreaker();
    usageLimitBreakers.set(scopeKey, breaker);
  }
  return breaker;
}

// Existing thread openings retain the launch instructions used when they were created.
const historicalStandingChildPreamble =
  "Before editing, call ec_lesson_read for the root named in the task, or the thread workspace when none is named. Read that root's AGENTS.md. Read the `.agents/skills/<name>/SKILL.md` whose description matches the task. Follow them. After a user correction, a failed approach, or a review finding that would recur, call ec_lesson_add on that root. A clean success writes no lesson. Before a cargo build, release.js, mini-release, or stage-deploy, call ec_build_hint on that folder with the files the build reads or writes. When clear is false, report the hint links to the user and wait. Do not build.";

function stripDelegatedPromptBoilerplate(message: string | null | undefined): string {
  if (!message) return "";
  let rest = message
    .trimStart()
    .replace(/^Ultrathink:\r?\n/i, "")
    .trimStart()
    .replace(/^Act as the .+? sub-agent for this task\.(?:\r?\n|$)/i, "")
    .trimStart();
  for (const preamble of [
    STANDING_CHILD_PREAMBLE,
    PREINJECTED_STANDING_CHILD_PREAMBLE,
    READ_ONLY_STANDING_CHILD_PREAMBLE,
    READ_ONLY_PREINJECTED_STANDING_CHILD_PREAMBLE,
    historicalStandingChildPreamble,
  ]) {
    if (rest.startsWith(preamble)) {
      rest = rest.slice(preamble.length).trimStart();
      break;
    }
  }
  rest = stripLeadingHostEnvironment(rest);
  if (rest.startsWith(PREINJECTED_ROOT_CONTEXT_GUIDANCE)) {
    rest = rest
      .slice(PREINJECTED_ROOT_CONTEXT_GUIDANCE.length)
      .trimStart()
      .replace(/^<preinjected_workspace_context\b[\s\S]*?<\/preinjected_workspace_context>/, "")
      .trimStart();
  }
  const frame = /^<handoff_context chars="(\d+)">\n/.exec(rest);
  if (frame !== null) {
    const closing = "\n</handoff_context>";
    const end = frame[0].length + Number(frame[1]);
    return rest.startsWith(closing, end) ? rest.slice(end + closing.length).trimStart() : "";
  }
  return rest.replace(/^<handoff_context>\r?\n[\s\S]*?\r?\n<\/handoff_context>/, "").trimStart();
}

function findRoleByIdOrLabel(
  roles: ReadonlyArray<AgentRole>,
  token: string | undefined,
): AgentRole | undefined {
  if (token === undefined) return undefined;
  return (
    roles.find((role) => role.id.toLowerCase() === token) ??
    roles.find((role) => role.label.toLowerCase() === token)
  );
}

function inferDelegatedSubagentRoleFromHint(
  roles: ReadonlyArray<AgentRole>,
  hint: string | null | undefined,
  findRole: typeof findDelegatedRole,
  options?: { readonly allowExactLine?: boolean },
): AgentRole | undefined {
  const firstLine = stripDelegatedPromptBoilerplate(hint)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) return undefined;
  const subagentRoles = roles.filter((role) => role.id !== "orchestrator");
  const teamMatch = TEAM_ROLE_PATTERN.exec(firstLine)?.[1]?.toLowerCase();
  const fromTeam = findRole(subagentRoles, teamMatch);
  if (fromTeam !== undefined) return fromTeam;
  const headerMatch = LEADING_ROLE_HEADER_PATTERN.exec(firstLine);
  if (headerMatch?.[1] !== undefined) {
    const fromBracketHeader = findRole(subagentRoles, headerMatch[1].toLowerCase());
    if (fromBracketHeader !== undefined) return fromBracketHeader;
  }
  if (headerMatch?.[2] !== undefined) {
    const fromColonHeader = findRoleByIdOrLabel(subagentRoles, headerMatch[2].toLowerCase());
    if (fromColonHeader !== undefined) return fromColonHeader;
  }
  return options?.allowExactLine === true
    ? findRoleByIdOrLabel(subagentRoles, firstLine.toLowerCase())
    : undefined;
}

export function resolveDelegationFallbackRole(
  roles: ReadonlyArray<AgentRole>,
  explicitRole: string | undefined,
  taskPrompt: string,
): AgentRole | undefined {
  if (explicitRole !== undefined && explicitRole !== "general") {
    const matched = findDelegatedRole(roles, explicitRole);
    if (matched !== undefined) return matched;
  }
  const promptRole = delegatedRoleFromPrompt(taskPrompt);
  if (promptRole !== undefined) {
    const matched = findDelegatedRole(roles, promptRole);
    if (matched !== undefined) return matched;
  }
  return inferDelegatedSubagentRoleFromHint(roles, taskPrompt, findDelegatedRole);
}

function resolveAcpFallbackModel(
  provider: ServerProvider,
  advertised: ServerProvider["models"][number] | undefined,
  model: string,
): string {
  if (
    advertised === undefined &&
    (provider.driver === "acp" || provider.driver === "acpRegistry") &&
    (provider.models.length > 0 || provider.driver === "acpRegistry")
  ) {
    return model === "auto" ? "auto" : "default";
  }
  return model;
}

export function resolveEligibleRoleFallbackSelection(input: {
  readonly role: AgentRole | undefined;
  readonly limitedSelection: Pick<ModelSelection, "instanceId" | "model">;
  readonly attemptedSelections?: ReadonlyArray<Pick<ModelSelection, "instanceId" | "model">>;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly settings: ServerSettings;
  readonly projectId: ProjectId | null;
  readonly nowMs: number;
  readonly breaker?: UsageLimitCircuitBreaker;
}): {
  readonly role: AgentRole;
  readonly provider: ServerProvider;
  readonly selection: ModelSelection;
} | null {
  const fallback = input.role?.fallbackModelSelection ?? null;
  if (input.role === undefined || fallback === null) return null;
  const targetProvider = input.providers.find(
    (provider) => provider.instanceId === fallback.instanceId,
  );
  if (targetProvider === undefined) {
    return null;
  }
  if (
    !canAutomaticallySubstituteProvider(input.limitedSelection, targetProvider, {
      providers: input.providers,
      settings: input.settings,
    })
  ) {
    return null;
  }
  const targetModel =
    targetProvider.models.find((model) => model.slug === fallback.model) ??
    targetProvider.models.find((model) =>
      model.aliases?.some((alias) => alias.toLowerCase() === fallback.model.toLowerCase()),
    );
  const resolvedModel = resolveAcpFallbackModel(targetProvider, targetModel, fallback.model);
  if (
    fallback.instanceId === input.limitedSelection.instanceId &&
    (fallback.model === input.limitedSelection.model ||
      resolvedModel === input.limitedSelection.model)
  ) {
    return null;
  }
  if (
    input.attemptedSelections?.some(
      (selection) =>
        selection.instanceId === fallback.instanceId &&
        (selection.model === fallback.model || selection.model === resolvedModel),
    )
  ) {
    return null;
  }
  if (
    !isUsageLimitAlternateEligible(
      targetProvider,
      resolvedModel,
      input.nowMs,
      input.settings,
      input.projectId,
    ) ||
    input.breaker?.getActiveFailure({
      instanceId: fallback.instanceId,
      model: resolvedModel,
      provider: targetProvider,
      nowMs: input.nowMs,
    }) !== undefined
  ) {
    return null;
  }
  const resolvedTargetModel =
    targetModel ??
    (resolvedModel === fallback.model
      ? undefined
      : (targetProvider.models.find((model) => model.slug === resolvedModel) ??
        targetProvider.models.find((model) =>
          model.aliases?.some((alias) => alias.toLowerCase() === resolvedModel.toLowerCase()),
        )));
  const resolvedSelection: ModelSelection =
    resolvedModel === fallback.model ? fallback : { ...fallback, model: resolvedModel };
  return {
    role: input.role,
    provider: targetProvider,
    selection: sanitizeModelSelectionOptions(
      resolvedSelection,
      resolvedTargetModel?.capabilities?.optionDescriptors?.map((descriptor) => descriptor.id),
    ),
  };
}

export function recoveryRole(
  thread: Pick<
    ProjectionLimitRecoveryCandidate,
    "delegatedTaskId" | "firstUserPrompt" | "modelSelection" | "title"
  >,
  roles: ReadonlyArray<AgentRole>,
  assignments: AgentRoleAssignments | null | undefined,
  parentTaskPrompt?: string,
  assignedRole?: OrchestrationV2Subagent["assignedRole"],
) {
  if (thread.delegatedTaskId == null) {
    return hasAgentTeamLeadPreamble(thread.firstUserPrompt ?? "")
      ? roles.find((role) => role.id === "orchestrator")
      : undefined;
  }
  if (assignedRole !== undefined) return findDelegatedRole(roles, assignedRole);
  const explicit =
    delegatedRoleFromPrompt(thread.firstUserPrompt) ?? delegatedRoleFromPrompt(parentTaskPrompt);
  const role = findLegacyDelegatedRole(roles, explicit);
  if (role !== undefined) return role;
  const subagentRoles = roles.filter((candidate) => candidate.id !== "orchestrator");
  const matches = subagentRoles.filter((candidate) => {
    const selection = assignments?.[candidate.id];
    const routineSelection = candidate.routineModelSelection ?? undefined;
    return (
      (selection?.instanceId === thread.modelSelection.instanceId &&
        selection.model === thread.modelSelection.model) ||
      (routineSelection?.instanceId === thread.modelSelection.instanceId &&
        routineSelection.model === thread.modelSelection.model)
    );
  });
  if (matches.length === 1) return matches[0];
  const candidates = matches.length > 1 ? matches : subagentRoles;
  return (
    inferDelegatedSubagentRoleFromHint(
      candidates,
      thread.firstUserPrompt,
      findLegacyDelegatedRole,
    ) ??
    inferDelegatedSubagentRoleFromHint(candidates, parentTaskPrompt, findLegacyDelegatedRole) ??
    inferDelegatedSubagentRoleFromHint(candidates, thread.title, findLegacyDelegatedRole, {
      allowExactLine: true,
    })
  );
}

export function resolveSubagentUsageLimitFallback(input: {
  readonly childThread: Pick<
    OrchestrationV2AppThread,
    | "projectId"
    | "lineage"
    | "archivedAt"
    | "deletedAt"
    | "settledOverride"
    | "agentRoles"
    | "agentRoleAssignments"
    | "title"
  > & {
    readonly forkedFrom?: { readonly type: string } | null | undefined;
  };
  readonly blockedRun: OrchestrationV2Run | undefined;
  readonly taskRuns: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "modelSelection">>;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly runtimeRequests: ReadonlyArray<Pick<OrchestrationV2RuntimeRequest, "status" | "kind">>;
  readonly firstUserPrompt?: string | null | undefined;
  readonly parentTaskPrompt?: string | undefined;
  readonly parentTask:
    | (Pick<
        OrchestrationV2Subagent,
        "id" | "origin" | "result" | "prompt" | "teamSlot" | "assignedRole"
      > & {
        readonly cancelledRunId?: OrchestrationV2Subagent["cancelledRunId"] | undefined;
      })
    | undefined;
  readonly settings: ServerSettings;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly nowMs: number;
}): {
  readonly role: AgentRole;
  readonly selection: ModelSelection;
  readonly backoffUntilMs?: number;
} | null {
  const { childThread, blockedRun, parentTask } = input;
  if (
    childThread.lineage.relationshipToParent !== "subagent" ||
    childThread.lineage.parentThreadId === null ||
    childThread.forkedFrom?.type !== "node" ||
    childThread.archivedAt !== null ||
    childThread.deletedAt !== null ||
    childThread.settledOverride === "settled" ||
    input.runtimeRequests.some(
      (request) => request.status === "pending" && request.kind !== "usage_limit_choice",
    )
  ) {
    return null;
  }
  if (
    parentTask === undefined ||
    parentTask.teamSlot !== undefined ||
    parentTask.origin !== "app_owned" ||
    parentTask.result !== null ||
    parentTask.cancelledRunId !== undefined
  ) {
    return null;
  }
  const failure =
    blockedRun === undefined ? null : latestRootProviderFailure(blockedRun, input.turnItems);
  if (
    blockedRun === undefined ||
    blockedRun.status !== "failed" ||
    failure?.class !== "usage_limit"
  ) {
    return null;
  }
  const projectSettings = resolveProjectSettings(input.settings, childThread.projectId).settings;
  const roles = childThread.agentRoles ?? projectSettings.agentRoles ?? [];
  const assignments = childThread.agentRoleAssignments ?? projectSettings.agentRoleAssignments;
  const role = recoveryRole(
    {
      delegatedTaskId: parentTask.id,
      firstUserPrompt: input.firstUserPrompt ?? null,
      modelSelection: blockedRun.modelSelection,
      title: childThread.title,
    },
    roles,
    assignments,
    input.parentTaskPrompt ?? parentTask.prompt,
    parentTask.assignedRole,
  );
  const resolved = resolveEligibleRoleFallbackSelection({
    role,
    limitedSelection: blockedRun.modelSelection,
    attemptedSelections: input.taskRuns.map((run) => run.modelSelection),
    providers: input.providers,
    settings: input.settings,
    projectId: childThread.projectId,
    nowMs: input.nowMs,
  });
  if (resolved === null) return null;
  const backoffUntilMs = resolveShortBurstBackoffUntilMs({
    blockedRun,
    failure,
    targetInstanceId: resolved.selection.instanceId,
    nowMs: input.nowMs,
  });
  return backoffUntilMs === undefined
    ? { role: resolved.role, selection: resolved.selection }
    : { role: resolved.role, selection: resolved.selection, backoffUntilMs };
}
