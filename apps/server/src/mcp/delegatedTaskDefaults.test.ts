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
  ])("gives role %s 200,000 soft / 250,000 hard at every tier", (role) => {
    for (const tier of ["routine", "complex", undefined] as const) {
      expect(defaultDelegatedTokenBudget({ role, tier })).toEqual({
        soft: 200_000,
        hard: 250_000,
      });
    }
  });

  it("normalizes role case and whitespace", () => {
    expect(defaultDelegatedTokenBudget({ role: " Planner ", tier: "routine" })).toEqual({
      soft: 200_000,
      hard: 250_000,
    });
    expect(defaultDelegatedTokenBudget({ role: " Researcher ", tier: "complex" })).toEqual({
      soft: 200_000,
      hard: 250_000,
    });
    expect(defaultDelegatedTokenBudget({ role: " Coder ", tier: "routine" })).toEqual({
      soft: 200_000,
      hard: 250_000,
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
