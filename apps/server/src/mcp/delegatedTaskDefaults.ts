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
const READ_ONLY_ROLE_IDS = new Set(["inspector", "planner"]);

const IMPLEMENTATION_COMPLEX_BUDGET: DelegatedTokenBudget = { soft: 180_000, hard: 280_000 };
const IMPLEMENTATION_ROUTINE_BUDGET: DelegatedTokenBudget = { soft: 100_000, hard: 160_000 };
const REVIEW_COMPLEX_BUDGET: DelegatedTokenBudget = { soft: 120_000, hard: 200_000 };
const REVIEW_ROUTINE_BUDGET: DelegatedTokenBudget = { soft: 64_000, hard: 120_000 };
const READ_ONLY_BUDGET: DelegatedTokenBudget = { soft: 64_000, hard: 120_000 };

function delegatedRoleGroup(
  role: string | null | undefined,
): "implementation" | "review" | "read-only" | undefined {
  const normalized = role?.trim().toLowerCase();
  if (normalized === undefined || normalized === "") return undefined;
  if (IMPLEMENTATION_ROLE_IDS.has(normalized)) return "implementation";
  if (isReviewRoundRole(normalized)) return "review";
  if (READ_ONLY_ROLE_IDS.has(normalized)) return "read-only";
  return undefined;
}

export function defaultDelegatedTokenBudget(
  input: DelegatedTaskDefaultsInput,
): DelegatedTokenBudget | undefined {
  const routine = input.tier === "routine";
  switch (delegatedRoleGroup(input.role)) {
    case "implementation":
      return routine ? IMPLEMENTATION_ROUTINE_BUDGET : IMPLEMENTATION_COMPLEX_BUDGET;
    case "review":
      return routine ? REVIEW_ROUTINE_BUDGET : REVIEW_COMPLEX_BUDGET;
    case "read-only":
      return READ_ONLY_BUDGET;
    case undefined:
      return undefined;
  }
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
