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
const DEFAULT_CHILD_BUDGET: DelegatedTokenBudget = { soft: 200_000, hard: 250_000 };

function delegatedRoleGroup(
  role: string | null | undefined,
): "implementation" | "review" | undefined {
  const normalized = role?.trim().toLowerCase();
  if (normalized === undefined || normalized === "") return undefined;
  if (IMPLEMENTATION_ROLE_IDS.has(normalized)) return "implementation";
  if (isReviewRoundRole(normalized)) return "review";
  return undefined;
}

export function defaultDelegatedTokenBudget(
  _input: DelegatedTaskDefaultsInput,
): DelegatedTokenBudget {
  return DEFAULT_CHILD_BUDGET;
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
