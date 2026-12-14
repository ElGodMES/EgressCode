import { describe, expect, it } from "@effect/vitest";

import {
  defaultDelegatedTokenBudget,
  routineDelegatedInteractionMode,
} from "./delegatedTaskDefaults.ts";

describe("defaultDelegatedTokenBudget", () => {
  it.each([
    "planner",
    "recon",
    "inspector",
    "research",
    "researcher",
    "architect",
    "performance-specialist",
  ])("gives planner/recon role %s 28,000 soft / 35,000 hard at every tier", (role) => {
    for (const tier of ["routine", "complex", undefined] as const) {
      expect(defaultDelegatedTokenBudget({ role, tier })).toEqual({
        soft: 28_000,
        hard: 35_000,
      });
    }
  });

  it.each([
    "implementation",
    "implementer",
    "coder",
    "review",
    "reviewer",
    "security-reviewer",
    "general",
    "test",
    "test-engineer",
    "design",
    "",
    null,
    undefined,
  ])("gives ordinary role %s 25,600 soft / 32,000 hard at every tier", (role) => {
    for (const tier of ["routine", "complex", undefined] as const) {
      expect(defaultDelegatedTokenBudget({ role, tier })).toEqual({
        soft: 25_600,
        hard: 32_000,
      });
    }
  });

  it("normalizes role case and whitespace", () => {
    expect(defaultDelegatedTokenBudget({ role: " Planner ", tier: "routine" })).toEqual({
      soft: 28_000,
      hard: 35_000,
    });
    expect(defaultDelegatedTokenBudget({ role: " Researcher ", tier: "complex" })).toEqual({
      soft: 28_000,
      hard: 35_000,
    });
    expect(defaultDelegatedTokenBudget({ role: " Coder ", tier: "routine" })).toEqual({
      soft: 25_600,
      hard: 32_000,
    });
  });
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
