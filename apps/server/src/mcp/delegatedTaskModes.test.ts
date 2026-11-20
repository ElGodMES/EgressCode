import { ProviderInstanceId } from "@egresscode/contracts";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "@effect/vitest";

import {
  isLeafInspectorPrompt,
  leafInspectorDelegationModes,
  leafInspectorDelegationRefused,
  LEAF_INSPECTOR_PROMPT_MARKER,
  resolveRuntimeMode,
  taskPrompt,
} from "./delegatedTaskModes.ts";

describe("delegatedTaskModes leaf Inspector", () => {
  it("marks and detects leaf Inspector prompts", () => {
    const prompt = taskPrompt({ task: "Find MAX_WALK_ENTRIES", role: "inspector" });
    expect(prompt.includes(LEAF_INSPECTOR_PROMPT_MARKER)).toBe(true);
    expect(prompt.includes("path:line")).toBe(true);
    expect(prompt.includes("delegate_task")).toBe(true);
    expect(prompt.includes("Do not delegate further")).toBe(true);
    expect(isLeafInspectorPrompt(prompt)).toBe(true);
    expect(!isLeafInspectorPrompt("ordinary task")).toBe(true);
  });

  it.effect("inherits so an unsupported parent mode can step down", () =>
    Effect.gen(function* () {
      expect(leafInspectorDelegationModes()).toEqual({
        runtimeMode: "inherit",
        interactionMode: "inherit",
      });
      const resolved = yield* resolveRuntimeMode(
        "auto",
        leafInspectorDelegationModes().runtimeMode,
        {
          modelSelection: { instanceId: ProviderInstanceId.make("pi"), model: "pi" },
          supportedRuntimeModes: ["approval-required", "full-access"],
        },
      );
      expect(resolved).toBe("approval-required");
    }),
  );

  it("refuses nested Inspector delegation and concurrent leaf Inspectors", () => {
    expect(
      leafInspectorDelegationRefused(
        { role: "inspector", isolation: undefined },
        { callerIsLeafInspector: true, activeLeafInspectorChildCount: 0 },
      ),
    ).toBe("Leaf Inspector delegates cannot call delegate_task.");

    expect(
      leafInspectorDelegationRefused(
        { role: "inspector", isolation: "worktree" },
        { callerIsLeafInspector: false, activeLeafInspectorChildCount: 0 },
      ),
    ).toBe('Leaf Inspector delegation uses the parent checkout. Omit isolation or use "shared".');

    expect(
      leafInspectorDelegationRefused(
        { role: "inspector", isolation: undefined },
        { callerIsLeafInspector: false, activeLeafInspectorChildCount: 1 },
      ) ?? "",
    ).toMatch(/already has an active leaf Inspector/);

    expect(
      leafInspectorDelegationRefused(
        { role: "implementation", isolation: undefined },
        { callerIsLeafInspector: false, activeLeafInspectorChildCount: 1 },
      ),
    ).toBeUndefined();
  });
});
