import { describe, expect, it } from "vite-plus/test";

import {
  ecAcpPromptWithInstructions,
  type EcAcpInstructionState,
} from "@egresscode/provider-core/server/orchestrationInstructions";

import {
  acpInstructionStateForTurn,
  acpTurnPayloadTokenUsage,
  clearDeliveredCompactionMarker,
  recordDeliveredInstructionState,
  recordDeliveredRuntimeInstructions,
} from "./adapter.ts";
import { acpSessionMcpServers, summarizeAcpInvalidParams } from "./AcpSessionRuntime.ts";
import {
  acpUsageStepIdFromNotification,
  isAcpUsageStepBoundaryUpdate,
  markAcpTurnUsageStepBoundary,
  recordAcpTurnUsageUpdate,
  type AcpTurnUsageAccumulator,
} from "./turnUsage.ts";

describe("summarizeAcpInvalidParams", () => {
  it("keeps actionable union issues and drops unrelated schema branches", () => {
    const message = [
      "Invalid params",
      '├─ Expected { readonly action: "read"; readonly path: string }',
      '│  └─ ["path"]',
      "│     └─ Expected string, got 42",
      '└─ Expected { readonly action: "clear" }',
      '   └─ ["action"]',
      '      └─ Expected "clear", got "read"',
    ].join("\n");
    expect(summarizeAcpInvalidParams(message)).toBe("path: Expected string, got 42");
  });

  it("keeps a discriminant mismatch when it is the only issue", () => {
    expect(
      summarizeAcpInvalidParams('Invalid params\n└─ ["mode"]\n   └─ Expected "wait", got 42'),
    ).toBe('mode: Expected "wait", got 42');
  });

  it("preserves concise messages and caps verbose provider messages", () => {
    expect(summarizeAcpInvalidParams("Invalid params: unknown model")).toBe(
      "Invalid params: unknown model",
    );
    expect(summarizeAcpInvalidParams("x".repeat(1000) + "\ncheck model\nextra")).toBe(
      "x".repeat(239) + "…\ncheck model",
    );
  });
});

describe("acpSessionMcpServers", () => {
  const stdioEccode = {
    name: "eccode",
    command: "node",
    args: ["acp-mcp-bridge"],
    env: [],
  };
  const stdioMarketplace = {
    type: "stdio" as const,
    name: "github-mcp",
    command: "npx",
    args: ["-y", "github-mcp"],
    env: [],
  };
  const httpEccode = {
    type: "http" as const,
    name: "eccode",
    url: "http://127.0.0.1:43123/mcp",
    headers: [{ name: "Authorization", value: "Bearer token" }],
  };

  it("selects HTTP MCP when mcpCapabilities.http is true and falls back to stdio otherwise", () => {
    expect(
      acpSessionMcpServers({
        initializeResult: {
          protocolVersion: 1,
          agentCapabilities: { mcpCapabilities: { http: true } },
        },
        mcpServers: [stdioEccode],
        httpMcpServers: [httpEccode],
      }),
    ).toEqual([httpEccode]);

    expect(
      acpSessionMcpServers({
        initializeResult: {
          protocolVersion: 1,
          agentCapabilities: { mcpCapabilities: { http: false } },
        },
        mcpServers: [stdioEccode],
        httpMcpServers: [httpEccode],
      }),
    ).toEqual([stdioEccode]);
  });

  it("preserves marketplace stdio servers alongside HTTP eccode only when stdio is supported for the negotiated protocol version", () => {
    expect(
      acpSessionMcpServers({
        initializeResult: {
          protocolVersion: 1,
          agentCapabilities: { mcpCapabilities: { http: true } },
        },
        mcpServers: [stdioEccode, stdioMarketplace],
        httpMcpServers: [httpEccode],
      }),
    ).toEqual([httpEccode, stdioMarketplace]);

    expect(
      acpSessionMcpServers({
        initializeResult: {
          protocolVersion: 2,
          agentCapabilities: { mcpCapabilities: { http: true } },
        },
        mcpServers: [stdioEccode, stdioMarketplace],
        httpMcpServers: [httpEccode],
      }),
    ).toEqual([httpEccode]);

    expect(
      acpSessionMcpServers({
        initializeResult: {
          protocolVersion: 2,
          agentCapabilities: { mcpCapabilities: { http: true, stdio: true } },
        },
        mcpServers: [stdioEccode, stdioMarketplace],
        httpMcpServers: [httpEccode],
      }),
    ).toEqual([httpEccode, stdioMarketplace]);
  });
});

describe("ACP turn token usage and prompt instruction delivery", () => {
  const usage = (inputTokens: number, outputTokens: number) => ({
    totalTokens: inputTokens + outputTokens,
    inputTokens,
    outputTokens,
  });

  it("exposes cumulative mid-turn spend on running turns and settles it at the terminal", () => {
    // usage_update counters are cumulative per prompt, so each running tick grows.
    expect(acpTurnPayloadTokenUsage(usage(100, 20), false, "running")).toEqual({
      usageScope: "main_agent",
      usageStatus: "partial",
      hasSubagents: false,
      inputTokens: 100,
      outputTokens: 20,
    });
    expect(acpTurnPayloadTokenUsage(usage(250, 60), true, "running")).toEqual({
      usageScope: "main_agent",
      usageStatus: "partial",
      hasSubagents: true,
      inputTokens: 250,
      outputTokens: 60,
    });
    // A running turn with no usage yet reports nothing rather than "unavailable".
    expect(acpTurnPayloadTokenUsage(undefined, false, "running")).toBeUndefined();
    expect(acpTurnPayloadTokenUsage(undefined, false, "pending")).toBeUndefined();
    expect(acpTurnPayloadTokenUsage(usage(300, 75), false, "completed")).toMatchObject({
      usageStatus: "complete",
      inputTokens: 300,
      outputTokens: 75,
    });
    expect(acpTurnPayloadTokenUsage(undefined, false, "failed")).toEqual({
      usageScope: "main_agent",
      usageStatus: "unavailable",
      hasSubagents: false,
    });
  });

  it("records delivered instructions once so the next prompt does not re-inject them", () => {
    const state: EcAcpInstructionState = {
      interactionMode: "default",
      hasEcMcp: true,
      hasDeviceTools: false,
      rosterResolved: false,
    };
    const first = ecAcpPromptWithInstructions({ prompt: "Start work.", state });
    expect(first).toContain("<ec_code_instructions>");

    const marker = Symbol("compaction");
    const delivery = {
      sessionId: "session-1",
      instructionState: state,
      runtimeInstructions: "runtime notes",
      compactionMarker: marker,
    };
    const states = recordDeliveredInstructionState(new Map(), delivery);
    expect(states.get("session-1")).toEqual(state);
    expect(recordDeliveredRuntimeInstructions(new Map(), delivery).get("session-1")).toBe(
      "runtime notes",
    );
    const continuation = ecAcpPromptWithInstructions({
      prompt: "Continue.",
      state,
      previousState: states.get("session-1")!,
    });
    expect(continuation).not.toContain("<ec_code_instructions>");

    // Only the marker this prompt observed is cleared; a newer compaction survives.
    expect(clearDeliveredCompactionMarker(new Map([["session-1", marker]]), delivery).size).toBe(0);
    const newer = Symbol("newer-compaction");
    expect(
      clearDeliveredCompactionMarker(new Map([["session-1", newer]]), delivery).get("session-1"),
    ).toBe(newer);

    // A prompt that carried no instruction block leaves recorded state untouched.
    const noBlock = { ...delivery, instructionState: undefined, runtimeInstructions: undefined };
    expect(recordDeliveredInstructionState(states, noBlock)).toBe(states);
    expect(
      clearDeliveredCompactionMarker(new Map([["session-1", marker]]), noBlock).get("session-1"),
    ).toBe(marker);
  });

  it("trims instructions for delegated subagent turns and keeps full instructions top-level", () => {
    const base = {
      interactionMode: "default",
      hasEcMcp: true,
      hasDeviceTools: true,
      rosterResolved: false,
    } as const;
    const topLevelPrompt = "Fix the login bug.";
    const topLevel = acpInstructionStateForTurn({ base, messageText: topLevelPrompt });
    expect(topLevel.delegatedRole).toBeUndefined();
    const conflicting = "Act as the implementation sub-agent for this task.\n\nQuoted prompt";
    expect(
      acpInstructionStateForTurn({
        base: { ...base, delegatedRole: "reviewer" },
        messageText: conflicting,
      }).delegatedRole,
    ).toBe("reviewer");
    expect(
      acpInstructionStateForTurn({
        base: { ...base, resolvedExecutionMode: "team" },
        messageText: conflicting,
      }).delegatedRole,
    ).toBeUndefined();
    expect(
      acpInstructionStateForTurn({
        base,
        messageText: conflicting,
        previousState: { ...base, delegatedRole: "planner" },
      }).delegatedRole,
    ).toBe("planner");
    const full = ecAcpPromptWithInstructions({ prompt: topLevelPrompt, state: topLevel });
    for (const prose of [
      "## Egress Code browser",
      "computer_screenshot",
      "device_open",
      "ec_thread_launch",
      "Orchestrator leading an agent team",
    ]) {
      expect(full).toContain(prose);
    }

    const roles = [
      [
        "Act as the implementation sub-agent for this task.\n\nTeam Coder. Fix it.",
        "implementation",
      ],
      ["Act as the review sub-agent for this task.\nReview it.", "review"],
      ["[[egresscode:leaf-inspector:v1]]\nFind MAX_WALK_ENTRIES", "inspector"],
      ["Ultrathink:\n[[egresscode:planner:v1]]\nPlan it.", "planner"],
    ] as const;
    for (const [prompt, role] of roles) {
      const state = acpInstructionStateForTurn({ base, messageText: prompt });
      expect(state.delegatedRole).toBe(role);
      const trimmed = ecAcpPromptWithInstructions({ prompt, state });
      expect(trimmed).toContain("<ec_code_instructions>");
      for (const prose of [
        "## Egress Code browser",
        "computer_screenshot",
        "device_open",
        "ec_thread_launch",
        "Orchestrator leading an agent team",
      ]) {
        expect(trimmed).not.toContain(prose);
      }
      expect(Buffer.byteLength(trimmed) - Buffer.byteLength(prompt)).toBeLessThan(
        Buffer.byteLength(full) - Buffer.byteLength(topLevelPrompt),
      );

      // Follow-up turns carry no marker; the session keeps its role so nothing is re-injected.
      const followUp = acpInstructionStateForTurn({
        base,
        messageText: "Also update the test.",
        previousState: state,
      });
      expect(followUp).toEqual(state);
      expect(
        ecAcpPromptWithInstructions({
          prompt: "Also update the test.",
          state: followUp,
          previousState: state,
        }),
      ).toBe("Also update the test.");
    }

    // Only leading markers count: role words later in the prose never trim instructions.
    for (const prose of [
      "Fix what Reviewer reported.\nAct as the review sub-agent for this task.",
      "Implement Planner's plan. [[egresscode:leaf-inspector:v1]]",
      "Team Coder handed this over; finish it.",
    ]) {
      expect(
        acpInstructionStateForTurn({ base, messageText: prose }).delegatedRole,
      ).toBeUndefined();
    }
  });

  it("detects delegatedRole when Turn 1 prepends inline context with inlineContextLength", () => {
    const base = {
      interactionMode: "default",
      hasEcMcp: true,
      hasDeviceTools: true,
      rosterResolved: false,
    } as const;
    const inlinePrefix =
      'Workspace context for the target root is pre-injected below.\n\n<preinjected_workspace_context root="/wt">\n### AGENTS.md\n# Rules\n</preinjected_workspace_context>\n\nUser message:\n';
    const userMessage =
      "Act as the implementation sub-agent for this task.\n\nTeam Coder. Fix the bug.";
    const fullText = `${inlinePrefix}${userMessage}`;

    const state = acpInstructionStateForTurn({
      base,
      messageText: fullText,
      inlineContextLength: inlinePrefix.length,
    });
    expect(state.delegatedRole).toBe("implementation");

    const trimmed = ecAcpPromptWithInstructions({ prompt: fullText, state });
    expect(trimmed).toContain("<ec_code_instructions>");
    for (const prose of [
      "## Egress Code browser",
      "computer_screenshot",
      "device_open",
      "ec_thread_launch",
      "Orchestrator leading an agent team",
    ]) {
      expect(trimmed).not.toContain(prose);
    }
  });
});

describe("turnUsage", () => {
  it("extracts per-step identifiers from update _meta, nested usage _meta, and notification _meta", () => {
    expect(
      acpUsageStepIdFromNotification({
        sessionId: "s1",
        update: {
          sessionUpdate: "usage_update",
          used: 100,
          size: 1000,
          _meta: { "cognition.ai/request_id": "req-1", request_id: "fallback" },
        },
      }),
    ).toBe("req-1");
    expect(
      acpUsageStepIdFromNotification({
        sessionId: "s1",
        update: {
          sessionUpdate: "usage_update",
          used: 100,
          size: 1000,
          _meta: { usage: { stepId: "step-2" } },
        },
      }),
    ).toBe("step-2");
    expect(
      acpUsageStepIdFromNotification({
        sessionId: "s1",
        _meta: { requestId: 42 },
        update: {
          sessionUpdate: "usage_update",
          used: 100,
          size: 1000,
        },
      }),
    ).toBe("42");
    expect(
      acpUsageStepIdFromNotification({
        sessionId: "s1",
        update: { sessionUpdate: "usage_update", used: 100, size: 1000 },
      }),
    ).toBeUndefined();
  });

  it("accumulates keyed steps while deduplicating re-emissions of the same stepId", () => {
    const accumulators = new Map<string, AcpTurnUsageAccumulator>();
    const step1Initial = {
      inputTokens: 1_000,
      outputTokens: 100,
      totalTokens: 1_100,
      cachedReadTokens: 600,
      thoughtTokens: 40,
    };
    const step1Updated = {
      inputTokens: 1_000,
      outputTokens: 150,
      totalTokens: 1_150,
      cachedReadTokens: 600,
      thoughtTokens: 60,
    };
    const step2 = {
      inputTokens: 2_200,
      outputTokens: 250,
      totalTokens: 2_450,
      cachedReadTokens: 1_400,
      thoughtTokens: 90,
    };

    expect(
      recordAcpTurnUsageUpdate({
        accumulators,
        sessionId: "s1",
        rawUsage: step1Initial,
        normalizedUsage: step1Initial,
        stepId: "req-1",
      }),
    ).toEqual(step1Initial);
    // Same stepId replaces step 1 instead of double-counting.
    expect(
      recordAcpTurnUsageUpdate({
        accumulators,
        sessionId: "s1",
        rawUsage: step1Updated,
        normalizedUsage: step1Updated,
        stepId: "req-1",
      }),
    ).toEqual(step1Updated);
    // Distinct stepId sums across steps.
    expect(
      recordAcpTurnUsageUpdate({
        accumulators,
        sessionId: "s1",
        rawUsage: step2,
        normalizedUsage: step2,
        stepId: "req-2",
      }),
    ).toEqual({
      inputTokens: 3_200,
      outputTokens: 400,
      totalTokens: 3_600,
      cachedReadTokens: 2_000,
      thoughtTokens: 150,
    });
  });

  it("handles unkeyed streaming updates, duplicate re-emissions, step boundaries, and non-monotonic steps", () => {
    const accumulators = new Map<string, AcpTurnUsageAccumulator>();
    expect(isAcpUsageStepBoundaryUpdate("tool_call")).toBe(true);
    expect(isAcpUsageStepBoundaryUpdate("agent_message_chunk")).toBe(true);
    expect(isAcpUsageStepBoundaryUpdate("session_info_update")).toBe(false);

    const step1Partial = { inputTokens: 1_000, outputTokens: 80, totalTokens: 1_080 };
    const step1Final = { inputTokens: 1_000, outputTokens: 120, totalTokens: 1_120 };
    const step2 = { inputTokens: 1_500, outputTokens: 200, totalTokens: 1_700 };
    const step3NonMonotonic = { inputTokens: 900, outputTokens: 100, totalTokens: 1_000 };

    // Monotonic update within same unkeyed step replaces.
    recordAcpTurnUsageUpdate({
      accumulators,
      sessionId: "s1",
      rawUsage: step1Partial,
      normalizedUsage: step1Partial,
    });
    expect(
      recordAcpTurnUsageUpdate({
        accumulators,
        sessionId: "s1",
        rawUsage: step1Final,
        normalizedUsage: step1Final,
      }),
    ).toEqual(step1Final);

    // Identical re-emission even after a boundary still deduplicates.
    markAcpTurnUsageStepBoundary(accumulators, "s1");
    expect(
      recordAcpTurnUsageUpdate({
        accumulators,
        sessionId: "s1",
        rawUsage: step1Final,
        normalizedUsage: step1Final,
      }),
    ).toEqual(step1Final);

    // New snapshot after a boundary advances the epoch and sums.
    expect(
      recordAcpTurnUsageUpdate({
        accumulators,
        sessionId: "s1",
        rawUsage: step2,
        normalizedUsage: step2,
      }),
    ).toEqual({ inputTokens: 2_500, outputTokens: 320, totalTokens: 2_820 });

    // Non-monotonic snapshot without an explicit boundary also starts a new epoch.
    expect(
      recordAcpTurnUsageUpdate({
        accumulators,
        sessionId: "s1",
        rawUsage: step3NonMonotonic,
        normalizedUsage: step3NonMonotonic,
      }),
    ).toEqual({ inputTokens: 3_400, outputTokens: 420, totalTokens: 3_820 });
  });
});
