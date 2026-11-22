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
  createUsageLimitCircuitBreaker,
  isUsageLimitAlternateEligible,
  type UsageLimitCircuitBreaker,
} from "@egresscode/shared/usageLimits";

import {
  delegatedRoleFromPrompt,
  findDelegatedRole,
  PREINJECTED_ROOT_CONTEXT_GUIDANCE,
  STANDING_CHILD_PREAMBLE,
} from "../mcp/delegatedTaskModes.ts";
import type { ProjectionLimitRecoveryCandidate } from "./ProjectionStore.ts";

const TEAM_ROLE_PATTERN = /^(?:Brief\s*:\s*)?Team\s+([A-Za-z0-9_-]+)\b/i;
const LEADING_ROLE_HEADER_PATTERN =
  /^(?:Brief\s*:\s*)?(?:\[([A-Za-z0-9_-]+)\]|([A-Za-z0-9_-]+)\s*[:—-])/i;

const usageLimitBreakers = new WeakMap<object, UsageLimitCircuitBreaker>();

export function usageLimitBreakerFor(scopeKey: object): UsageLimitCircuitBreaker {
  let breaker = usageLimitBreakers.get(scopeKey);
  if (breaker === undefined) {
    breaker = createUsageLimitCircuitBreaker();
    usageLimitBreakers.set(scopeKey, breaker);
  }
  return breaker;
}

function stripDelegatedPromptBoilerplate(message: string | null | undefined): string {
  if (!message) return "";
  let rest = message
    .trimStart()
    .replace(/^Ultrathink:\r?\n/i, "")
    .trimStart()
    .replace(/^Act as the .+? sub-agent for this task\.(?:\r?\n|$)/i, "")
    .trimStart();
  if (rest.startsWith(STANDING_CHILD_PREAMBLE)) {
    rest = rest.slice(STANDING_CHILD_PREAMBLE.length).trimStart();
  }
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
  options?: { readonly allowExactLine?: boolean },
): AgentRole | undefined {
  const firstLine = stripDelegatedPromptBoilerplate(hint)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) return undefined;
  const subagentRoles = roles.filter((role) => role.id !== "orchestrator");
  const teamMatch = TEAM_ROLE_PATTERN.exec(firstLine)?.[1]?.toLowerCase();
  const fromTeam = findDelegatedRole(subagentRoles, teamMatch);
  if (fromTeam !== undefined) return fromTeam;
  const headerMatch = LEADING_ROLE_HEADER_PATTERN.exec(firstLine);
  if (headerMatch?.[1] !== undefined) {
    const fromBracketHeader = findDelegatedRole(subagentRoles, headerMatch[1].toLowerCase());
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
  return inferDelegatedSubagentRoleFromHint(roles, taskPrompt);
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
  if (
    fallback.instanceId === input.limitedSelection.instanceId &&
    fallback.model === input.limitedSelection.model
  ) {
    return null;
  }
  if (
    input.attemptedSelections?.some(
      (selection) =>
        selection.instanceId === fallback.instanceId && selection.model === fallback.model,
    )
  ) {
    return null;
  }
  const targetProvider = input.providers.find(
    (provider) => provider.instanceId === fallback.instanceId,
  );
  if (
    targetProvider === undefined ||
    !isUsageLimitAlternateEligible(
      targetProvider,
      fallback.model,
      input.nowMs,
      input.settings,
      input.projectId,
    ) ||
    input.breaker?.getActiveFailure({
      instanceId: fallback.instanceId,
      model: fallback.model,
      provider: targetProvider,
      nowMs: input.nowMs,
    }) !== undefined
  ) {
    return null;
  }
  const targetModel =
    targetProvider.models.find((model) => model.slug === fallback.model) ??
    targetProvider.models.find((model) =>
      model.aliases?.some((alias) => alias.toLowerCase() === fallback.model.toLowerCase()),
    );
  return {
    role: input.role,
    provider: targetProvider,
    selection: sanitizeModelSelectionOptions(
      fallback,
      targetModel?.capabilities?.optionDescriptors?.map((descriptor) => descriptor.id),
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
) {
  if (thread.delegatedTaskId == null) {
    return hasAgentTeamLeadPreamble(thread.firstUserPrompt ?? "")
      ? roles.find((role) => role.id === "orchestrator")
      : undefined;
  }
  const explicit =
    delegatedRoleFromPrompt(thread.firstUserPrompt) ?? delegatedRoleFromPrompt(parentTaskPrompt);
  const role = findDelegatedRole(roles, explicit);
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
    inferDelegatedSubagentRoleFromHint(candidates, thread.firstUserPrompt) ??
    inferDelegatedSubagentRoleFromHint(candidates, parentTaskPrompt) ??
    inferDelegatedSubagentRoleFromHint(candidates, thread.title, { allowExactLine: true })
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
    | (Pick<OrchestrationV2Subagent, "id" | "origin" | "result" | "prompt"> & {
        readonly cancelledRunId?: OrchestrationV2Subagent["cancelledRunId"] | undefined;
      })
    | undefined;
  readonly settings: ServerSettings;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly nowMs: number;
}): { readonly role: AgentRole; readonly selection: ModelSelection } | null {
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
    parentTask.origin !== "app_owned" ||
    parentTask.result !== null ||
    parentTask.cancelledRunId !== undefined
  ) {
    return null;
  }
  if (
    blockedRun === undefined ||
    blockedRun.status !== "failed" ||
    latestRootProviderFailure(blockedRun, input.turnItems)?.class !== "usage_limit"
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
  return resolved === null ? null : { role: resolved.role, selection: resolved.selection };
}
