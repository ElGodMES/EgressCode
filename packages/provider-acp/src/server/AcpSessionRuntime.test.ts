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
