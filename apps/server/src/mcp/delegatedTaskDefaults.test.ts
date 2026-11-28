import { describe, expect, it } from "@effect/vitest";

import {
  defaultDelegatedTokenBudget,
  routineDelegatedInteractionMode,
} from "./delegatedTaskDefaults.ts";

describe("defaultDelegatedTokenBudget", () => {
  it.each(["implementation", "implementer", "coder"])(
    "sizes %s budgets by tier, treating a missing tier as complex",
    (role) => {
      expect(defaultDelegatedTokenBudget({ role, tier: "complex" })).toEqual({
        soft: 360_000,
        hard: 720_000,
      });
      expect(defaultDelegatedTokenBudget({ role })).toEqual({ soft: 360_000, hard: 720_000 });
      expect(defaultDelegatedTokenBudget({ role, tier: "routine" })).toEqual({
        soft: 200_000,
        hard: 400_000,
      });
    },
  );

  it.each(["review", "reviewer", "security-reviewer"])(
    "sizes %s budgets by tier, treating a missing tier as complex",
    (role) => {
      expect(defaultDelegatedTokenBudget({ role, tier: "complex" })).toEqual({
        soft: 240_000,
        hard: 480_000,
      });
      expect(defaultDelegatedTokenBudget({ role })).toEqual({ soft: 240_000, hard: 480_000 });
      expect(defaultDelegatedTokenBudget({ role, tier: "routine" })).toEqual({
        soft: 128_000,
        hard: 256_000,
      });
    },
  );

  it.each(["inspector", "planner"])("gives read-only %s the same budget at every tier", (role) => {
    for (const tier of ["routine", "complex", undefined] as const) {
      expect(defaultDelegatedTokenBudget({ role, tier })).toEqual({
        soft: 256_000,
        hard: 512_000,
      });
    }
  });

  it("normalizes role case and whitespace", () => {
    expect(defaultDelegatedTokenBudget({ role: " Coder ", tier: "routine" })).toEqual({
      soft: 200_000,
      hard: 400_000,
    });
  });

  it.each(["general", "research", "test", "test-engineer", "design", "", null, undefined])(
    "returns no budget for role %s",
    (role) => {
      expect(defaultDelegatedTokenBudget({ role, tier: "routine" })).toBeUndefined();
      expect(defaultDelegatedTokenBudget({ role })).toBeUndefined();
    },
  );
});

describe("routineDelegatedInteractionMode", () => {
  it.each(["implementation", "implementer", "coder", "review", "reviewer", "security-reviewer"])(
    "defaults routine %s tasks with omitted or inherit interaction to default",
    (role) => {
      expect(routineDelegatedInteractionMode({ role, tier: "routine" })).toBe("default");
      expect(
        routineDelegatedInteractionMode({ role, tier: "routine", interactionMode: "inherit" }),
      ).toBe("default");
    },
  );

  it("does not override complex or missing tiers", () => {
    expect(routineDelegatedInteractionMode({ role: "coder", tier: "complex" })).toBeUndefined();
    expect(routineDelegatedInteractionMode({ role: "coder" })).toBeUndefined();
    expect(
      routineDelegatedInteractionMode({ role: "reviewer", interactionMode: "inherit" }),
    ).toBeUndefined();
  });

  it("keeps explicit interaction modes", () => {
    expect(
      routineDelegatedInteractionMode({ role: "coder", tier: "routine", interactionMode: "plan" }),
    ).toBeUndefined();
    expect(
      routineDelegatedInteractionMode({
        role: "reviewer",
        tier: "routine",
        interactionMode: "default",
      }),
    ).toBeUndefined();
  });

  it.each(["inspector", "planner", "general", "test-engineer", null, undefined])(
    "does not override routine %s tasks",
    (role) => {
      expect(routineDelegatedInteractionMode({ role, tier: "routine" })).toBeUndefined();
    },
  );
});
