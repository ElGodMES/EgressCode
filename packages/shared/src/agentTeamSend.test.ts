import { type ModelSelection, ProviderInstanceId } from "@egresscode/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  hasAgentTeamLeadPreamble,
  isAgentTeamThread,
  sanitizeModelSelectionOptions,
} from "./agentTeamSend.ts";

describe("agent team lead preamble", () => {
  it.each([
    ["You are leading an agent team. Orchestrate the work.", true],
    ["Ultrathink:\r\n\r\nYou are leading this agent team. Keep going.", true],
    ["Quoted below:\n > You are leading an agent team.", false],
    ["Quoted below:\n>> You are leading this agent team.", false],
    ['What does "You are leading an agent team." mean?', false],
  ] as const)("detects an unquoted preamble in %j", (text, expected) => {
    expect(hasAgentTeamLeadPreamble(text)).toBe(expected);
    expect(isAgentTeamThread([{ text }])).toBe(expected);
  });
});

describe("sanitizeModelSelectionOptions", () => {
  it("keeps supported options in order and omits the property when none are supported", () => {
    const target = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
    const effort = { id: "effort", value: "high" };
    const speed = { id: "speed", value: true };
    const selection: ModelSelection = { ...target, options: [effort, speed] };

    expect(sanitizeModelSelectionOptions(selection, new Set(["speed"]))).toEqual({
      ...target,
      options: [speed],
    });
    expect(sanitizeModelSelectionOptions(selection, [])).toEqual(target);
    for (const supported of [null, undefined, ["speed", "effort"]]) {
      expect(sanitizeModelSelectionOptions(selection, supported)).toBe(selection);
    }
  });
});
