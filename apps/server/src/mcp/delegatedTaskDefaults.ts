import type {
  OrchestratorMcpInteractionMode,
  OrchestratorMcpTaskTier,
} from "@egresscode/contracts";

import { isReviewRoundRole } from "./delegatedTaskModes.ts";

interface DelegatedTokenBudget {
  readonly soft: number;
  readonly hard: number;
}

interface DelegatedTaskDefaultsInput {
  readonly role: string | null | undefined;
  readonly tier?: OrchestratorMcpTaskTier | undefined;
}

const IMPLEMENTATION_ROLE_IDS = new Set(["implementation", "implementer", "coder"]);
const PLANNER_RECON_ROLE_IDS = new Set([
  "planner",
  "recon",
  "inspector",
  "research",
  "researcher",
  "architect",
  "performance-specialist",
]);

const PLANNER_RECON_BUDGET: DelegatedTokenBudget = { soft: 28_000, hard: 35_000 };
const DEFAULT_CHILD_BUDGET: DelegatedTokenBudget = { soft: 25_600, hard: 32_000 };

function delegatedRoleGroup(
  role: string | null | undefined,
): "implementation" | "review" | "planner-recon" | undefined {
  const normalized = role?.trim().toLowerCase();
  if (normalized === undefined || normalized === "") return undefined;
  if (IMPLEMENTATION_ROLE_IDS.has(normalized)) return "implementation";
  if (isReviewRoundRole(normalized)) return "review";
  if (PLANNER_RECON_ROLE_IDS.has(normalized)) return "planner-recon";
  return undefined;
}

export function defaultDelegatedTokenBudget(
  input: DelegatedTaskDefaultsInput,
): DelegatedTokenBudget {
  return delegatedRoleGroup(input.role) === "planner-recon"
    ? PLANNER_RECON_BUDGET
    : DEFAULT_CHILD_BUDGET;
}

export function routineDelegatedInteractionMode(
  input: DelegatedTaskDefaultsInput & {
    readonly interactionMode?: OrchestratorMcpInteractionMode | undefined;
  },
): "default" | undefined {
  if (input.tier !== "routine") return undefined;
  if (input.interactionMode !== undefined && input.interactionMode !== "inherit") return undefined;
  const group = delegatedRoleGroup(input.role);
  return group === "implementation" || group === "review" ? "default" : undefined;
}
