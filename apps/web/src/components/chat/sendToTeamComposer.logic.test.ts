import { createModelSelection } from "@egresscode/shared/model";
import { ProviderDriverKind, ProviderInstanceId } from "@egresscode/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  formatSendingToTeamStatus,
  formatSendToTeamChipTooltip,
  formatTeamRosterTriggerLabel,
  resolveSendToTeamBlockReason,
  resolveSendToTeamControlVisibility,
  resolveTeamRosterEffortLabel,
  resolveTeamRosterTooltipEntries,
  sendToTeamDisabledTooltip,
  shouldClearSendToTeamOnEligibilityLoss,
  shouldClearSendToTeamOnMultiSelect,
  shouldShowSendWithoutTeam,
  shouldShowTeamRosterTrigger,
} from "./sendToTeamComposer.logic";

describe("shouldShowSendWithoutTeam", () => {
  it("shows on a team thread recognized from history, not only a live selection", () => {
    expect(
      shouldShowSendWithoutTeam({
        routeKind: "server",
        multipleModelCount: 0,
        hasOrchestrator: true,
        isExistingTeamThread: true,
      }),
    ).toBe(true);
    expect(
      shouldShowSendWithoutTeam({
        routeKind: "server",
        multipleModelCount: 0,
        hasOrchestrator: true,
        isExistingTeamThread: false,
      }),
    ).toBe(false);
    expect(
      shouldShowSendWithoutTeam({
        routeKind: "draft",
        multipleModelCount: 2,
        hasOrchestrator: true,
        isExistingTeamThread: false,
      }),
    ).toBe(true);
  });
});

describe("resolveSendToTeamControlVisibility", () => {
  it("hides on multi-select, existing team threads, and pending input", () => {
    expect(
      resolveSendToTeamControlVisibility({
        multipleModelSelections: [
          { instanceId: ProviderInstanceId.make("a"), model: "m1" },
          { instanceId: ProviderInstanceId.make("b"), model: "m2" },
        ],
        isExistingTeamThread: false,
        pendingOrApprovalBlocksComposer: false,
        roleAssignmentCount: 3,
      }),
    ).toBe("hidden");
    expect(
      resolveSendToTeamControlVisibility({
        multipleModelSelections: null,
        isExistingTeamThread: true,
        pendingOrApprovalBlocksComposer: false,
        roleAssignmentCount: 3,
      }),
    ).toBe("hidden");
    expect(
      resolveSendToTeamControlVisibility({
        multipleModelSelections: null,
        isExistingTeamThread: false,
        pendingOrApprovalBlocksComposer: true,
        roleAssignmentCount: 3,
      }),
    ).toBe("hidden");
  });

  it("shows picker only when there are no role assignments", () => {
    expect(
      resolveSendToTeamControlVisibility({
        multipleModelSelections: null,
        isExistingTeamThread: false,
        pendingOrApprovalBlocksComposer: false,
        roleAssignmentCount: 0,
      }),
    ).toBe("picker-only");
  });

  it("shows footer and picker when alone with roles", () => {
    expect(
      resolveSendToTeamControlVisibility({
        multipleModelSelections: null,
        isExistingTeamThread: false,
        pendingOrApprovalBlocksComposer: false,
        roleAssignmentCount: 2,
      }),
    ).toBe("footer-and-picker");
  });
});

describe("resolveSendToTeamBlockReason", () => {
  const readyEntry = {
    instanceId: ProviderInstanceId.make("orch"),
    enabled: true,
    installed: true,
    isAvailable: true,
    isDefault: true,
    status: "ready" as const,
    models: [{ slug: "m", name: "M", isCustom: false, capabilities: {} }],
    driverKind: ProviderDriverKind.make("cursor"),
    displayName: "Cursor",
    snapshot: null as never,
  };

  it("reports missing orchestrator", () => {
    expect(
      resolveSendToTeamBlockReason({
        roleAssignments: {
          coder: createModelSelection(ProviderInstanceId.make("c"), "c1"),
        },
        providerInstanceEntries: [readyEntry],
      }),
    ).toBe("no-orchestrator");
  });
});

describe("sendToTeam labels and reset rules", () => {
  it("formats roster trigger labels", () => {
    expect(formatTeamRosterTriggerLabel(["A", "B"])).toBe("Team · A, B");
    expect(formatTeamRosterTriggerLabel(["A", "B", "C", "D"])).toBe("Team · A, B, 2 more");
  });

  it("formats status and chip tooltips", () => {
    expect(formatSendingToTeamStatus("Composer 2.5", 3)).toBe(
      "Sending to team · Composer 2.5 leads 3 teammates",
    );
    expect(formatSendToTeamChipTooltip("Composer 2.5", 3)).toMatch(/leads 3 teammates/);
  });

  it("maps disabled tooltips", () => {
    expect(sendToTeamDisabledTooltip(null, true)).toBe("Assign roles in Settings → Agent Teams");
    expect(sendToTeamDisabledTooltip("no-orchestrator", false)).toBe(
      "Assign an Orchestrator role to send to the team.",
    );
  });

  it("clears send intent when entering multi-select or losing eligibility", () => {
    expect(
      shouldClearSendToTeamOnMultiSelect([
        createModelSelection(ProviderInstanceId.make("a"), "m1"),
        createModelSelection(ProviderInstanceId.make("b"), "m2"),
      ]),
    ).toBe(true);
    expect(
      shouldClearSendToTeamOnEligibilityLoss({
        sendToTeam: true,
        visibility: "hidden",
        blockReason: null,
        noRoles: false,
      }),
    ).toBe(true);
    expect(
      shouldClearSendToTeamOnEligibilityLoss({
        sendToTeam: true,
        visibility: "footer-and-picker",
        blockReason: "orchestrator-unavailable",
        noRoles: false,
      }),
    ).toBe(false);
    expect(
      shouldShowTeamRosterTrigger({
        sendToTeam: false,
        isExistingTeamThread: true,
        sendWithoutTeam: false,
        rosterCount: 2,
      }),
    ).toBe(true);
    expect(
      shouldShowTeamRosterTrigger({
        sendToTeam: false,
        isExistingTeamThread: true,
        sendWithoutTeam: true,
        rosterCount: 2,
      }),
    ).toBe(false);
  });
});

describe("resolveTeamRosterTooltipEntries", () => {
  const readyProvider = (
    id: string,
    overrides?: Partial<{
      enabled: boolean;
      isAvailable: boolean;
      status: "ready" | "error";
    }>,
  ) => ({
    instanceId: ProviderInstanceId.make(id),
    enabled: overrides?.enabled ?? true,
    installed: true,
    isAvailable: overrides?.isAvailable ?? true,
    isDefault: id === "lead",
    status: overrides?.status ?? ("ready" as const),
    models: [],
    driverKind: ProviderDriverKind.make("cursor"),
    displayName: "Cursor",
    snapshot: null as never,
  });

  const roles = [
    { id: "coder", label: "Coder", description: "Writes code" },
    { id: "orchestrator", label: "Orchestrator", description: "Leads team" },
    { id: "reviewer", label: "Reviewer", description: "Reviews changes" },
  ];

  it("returns empty array when roleAssignments is undefined or empty", () => {
    expect(
      resolveTeamRosterTooltipEntries({
        roleAssignments: undefined,
        agentRoles: roles,
        instanceEntries: [],
        modelOptionsByInstance: new Map(),
      }),
    ).toEqual([]);
    expect(
      resolveTeamRosterTooltipEntries({
        roleAssignments: {},
        agentRoles: roles,
        instanceEntries: [],
        modelOptionsByInstance: new Map(),
      }),
    ).toEqual([]);
  });

  it("orders orchestrator first, then agentRoles order, then extra role keys, preserving shared models", () => {
    const sharedId = ProviderInstanceId.make("shared");
    const sharedSelection = createModelSelection(sharedId, "gpt-5");
    const entries = resolveTeamRosterTooltipEntries({
      roleAssignments: {
        extraRole: sharedSelection,
        reviewer: sharedSelection,
        orchestrator: sharedSelection,
        coder: sharedSelection,
      },
      agentRoles: roles,
      instanceEntries: [readyProvider("shared")],
      modelOptionsByInstance: new Map([
        [
          sharedId,
          [
            {
              slug: "gpt-5",
              name: "GPT-5 Full",
              shortName: "GPT-5",
              isCustom: false,
              capabilities: {},
            },
          ],
        ],
      ]),
    });

    expect(entries.map((entry) => entry.roleId)).toEqual([
      "orchestrator",
      "coder",
      "reviewer",
      "extraRole",
    ]);
    expect(entries.map((entry) => entry.roleLabel)).toEqual([
      "Orchestrator",
      "Coder",
      "Reviewer",
      "extraRole",
    ]);
    expect(entries.map((entry) => entry.isLead)).toEqual([true, false, false, false]);
    expect(entries.every((entry) => !entry.isUnavailable)).toBe(true);
    expect(entries.every((entry) => entry.shortModelLabel === "GPT-5")).toBe(true);
    expect(entries.every((entry) => entry.fullModelLabel === "GPT-5 Full")).toBe(true);
  });

  it("marks entries unavailable when provider is missing, disabled, unavailable, not ready, or model is unavailable", () => {
    const disabledId = ProviderInstanceId.make("disabled");
    const unavailId = ProviderInstanceId.make("unavail");
    const errorId = ProviderInstanceId.make("error");
    const missingId = ProviderInstanceId.make("missing");
    const modelUnavailId = ProviderInstanceId.make("model-unavail");

    const entries = resolveTeamRosterTooltipEntries({
      roleAssignments: {
        orchestrator: createModelSelection(disabledId, "m1"),
        coder: createModelSelection(unavailId, "m2"),
        reviewer: createModelSelection(errorId, "m3"),
        extra1: createModelSelection(missingId, "m4"),
        extra2: createModelSelection(modelUnavailId, "m5"),
      },
      agentRoles: roles,
      instanceEntries: [
        readyProvider("disabled", { enabled: false }),
        readyProvider("unavail", { isAvailable: false }),
        readyProvider("error", { status: "error" }),
        readyProvider("model-unavail"),
      ],
      modelOptionsByInstance: new Map([
        [
          modelUnavailId,
          [
            {
              slug: "m5",
              name: "Model 5",
              isCustom: false,
              isUnavailable: true,
              capabilities: {},
            },
          ],
        ],
      ]),
    });

    expect(entries.map((entry) => [entry.roleId, entry.isUnavailable])).toEqual([
      ["orchestrator", true],
      ["coder", true],
      ["reviewer", true],
      ["extra1", true],
      ["extra2", true],
    ]);
    expect(entries[0]?.shortModelLabel).toBe("m1");
    expect(entries[0]?.fullModelLabel).toBe("m1");
  });

  it("marks Antigravity entries unavailable when send-readiness is blocked", () => {
    const agId = ProviderInstanceId.make("antigravity");
    const entries = resolveTeamRosterTooltipEntries({
      roleAssignments: {
        orchestrator: createModelSelection(agId, "retired-model"),
      },
      agentRoles: roles,
      instanceEntries: [
        {
          ...readyProvider("antigravity"),
          driverKind: ProviderDriverKind.make("antigravity"),
          displayName: "Antigravity",
          snapshot: {
            instanceId: agId,
            driver: ProviderDriverKind.make("antigravity"),
            enabled: true,
            installed: true,
            status: "ready",
            version: null,
            slashCommands: [],
            skills: [],
            auth: { status: "authenticated" },
            checkedAt: "2026-01-01T00:00:00.000Z",
            models: [
              { slug: "current-model", name: "Current Model", isCustom: false, capabilities: {} },
            ],
          },
        },
      ],
      modelOptionsByInstance: new Map(),
    });

    expect(entries).toHaveLength(1);
    expect(entries[0]?.isUnavailable).toBe(true);
    expect(entries[0]?.shortModelLabel).toBe("retired-model");
    expect(entries[0]?.fullModelLabel).toBe("retired-model");
    expect(entries[0]?.effortLabel).toBeNull();
  });

  it("resolves compact effort labels for thought_level, reasoningEffort, effort, and thinkingLevel", () => {
    const agId = ProviderInstanceId.make("antigravity");
    const claudeId = ProviderInstanceId.make("claude");
    const codexId = ProviderInstanceId.make("codex");
    const thoughtLevelDescriptors = {
      optionDescriptors: [
        {
          id: "thought_level",
          label: "Thinking",
          type: "select" as const,
          role: "reasoning" as const,
          currentValue: "high",
          options: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium" },
            { id: "high", label: "High" },
            { id: "xhigh", label: "Extra High" },
          ],
        },
      ],
    };

    const withDescriptors = (value: string) =>
      resolveTeamRosterEffortLabel(
        createModelSelection(agId, "gemini-4-hydrogen", [{ id: "thought_level", value }]),
        {
          slug: "gemini-4-hydrogen",
          name: "Gemini 4 Hydrogen",
          isCustom: false,
          capabilities: thoughtLevelDescriptors,
        },
      );

    expect(withDescriptors("low")).toBe("Low");
    expect(withDescriptors("medium")).toBe("Medium");
    expect(withDescriptors("high")).toBe("High");
    expect(withDescriptors("xhigh")).toBe("XHigh");

    const withoutDescriptors = (value: string) =>
      resolveTeamRosterEffortLabel(
        createModelSelection(agId, "gemini-4-hydrogen", [{ id: "thought_level", value }]),
        undefined,
      );

    expect(withoutDescriptors("low")).toBe("Low");
    expect(withoutDescriptors("medium")).toBe("Medium");
    expect(withoutDescriptors("high")).toBe("High");
    expect(withoutDescriptors("xhigh")).toBe("XHigh");

    expect(
      resolveTeamRosterEffortLabel(
        createModelSelection(codexId, "gpt-5.4", [{ id: "reasoningEffort", value: "xhigh" }]),
        undefined,
      ),
    ).toBe("XHigh");

    expect(
      resolveTeamRosterEffortLabel(
        createModelSelection(claudeId, "claude-opus-5-5", [{ id: "effort", value: "high" }]),
        undefined,
      ),
    ).toBe("High");
    expect(
      resolveTeamRosterEffortLabel(
        createModelSelection(claudeId, "claude-opus-5-5", [{ id: "effort", value: "max" }]),
        undefined,
      ),
    ).toBe("Max");
    expect(
      resolveTeamRosterEffortLabel(
        createModelSelection(claudeId, "claude-opus-5-5", [{ id: "effort", value: "auto" }]),
        undefined,
      ),
    ).toBe("Auto");
    expect(
      resolveTeamRosterEffortLabel(
        createModelSelection(claudeId, "claude-opus-5-5", [{ id: "effort", value: "ultracode" }]),
        {
          slug: "claude-opus-5-5",
          name: "Claude Opus 5.5",
          isCustom: false,
          capabilities: {
            optionDescriptors: [
              {
                id: "effort",
                label: "Effort",
                type: "select",
                role: "reasoning",
                options: [
                  { id: "low", label: "Low" },
                  { id: "high", label: "High" },
                  { id: "xhigh", label: "Extra High" },
                ],
              },
              {
                id: "ultracode",
                label: "Ultracode",
                type: "boolean",
              },
            ],
          },
        },
      ),
    ).toBe("XHigh");

    expect(
      resolveTeamRosterEffortLabel(
        createModelSelection(agId, "gemini-3", [{ id: "thinkingLevel", value: "med" }]),
        undefined,
      ),
    ).toBe("Medium");
    expect(
      resolveTeamRosterEffortLabel(
        createModelSelection(agId, "gemini-3", [{ id: "thinking_level", value: "extra-high" }]),
        undefined,
      ),
    ).toBe("XHigh");
  });

  it("omits effortLabel when options are unset, set to default, or only contain non-reasoning options", () => {
    const codexId = ProviderInstanceId.make("codex");
    const modelWithDescriptorDefault = {
      slug: "gpt-5.4",
      name: "GPT-5.4",
      isCustom: false,
      capabilities: {
        optionDescriptors: [
          {
            id: "reasoningEffort",
            label: "Reasoning effort",
            type: "select" as const,
            role: "reasoning" as const,
            currentValue: "high",
            options: [
              { id: "low", label: "Low" },
              { id: "high", label: "High", isDefault: true },
            ],
          },
          {
            id: "fastMode",
            label: "Fast mode",
            type: "boolean" as const,
            currentValue: true,
          },
          {
            id: "serviceTier",
            label: "Service tier",
            type: "select" as const,
            options: [{ id: "flex", label: "Flex" }],
          },
        ],
      },
    };

    expect(
      resolveTeamRosterEffortLabel(
        createModelSelection(codexId, "gpt-5.4"),
        modelWithDescriptorDefault,
      ),
    ).toBeNull();
    expect(
      resolveTeamRosterEffortLabel(
        createModelSelection(codexId, "gpt-5.4", [{ id: "reasoningEffort", value: "default" }]),
        modelWithDescriptorDefault,
      ),
    ).toBeNull();
    expect(
      resolveTeamRosterEffortLabel(
        createModelSelection(codexId, "gpt-5.4", [
          { id: "fastMode", value: true },
          { id: "serviceTier", value: "flex" },
        ]),
        modelWithDescriptorDefault,
      ),
    ).toBeNull();

    const tooltipEntries = resolveTeamRosterTooltipEntries({
      roleAssignments: {
        orchestrator: createModelSelection(codexId, "gpt-5.4", [
          { id: "reasoningEffort", value: "high" },
        ]),
        coder: createModelSelection(codexId, "gpt-5.4"),
      },
      agentRoles: roles,
      instanceEntries: [
        {
          ...readyProvider("codex"),
          models: [modelWithDescriptorDefault],
        },
      ],
      modelOptionsByInstance: new Map([
        [codexId, [{ slug: "gpt-5.4", name: "GPT-5.4", isCustom: false }]],
      ]),
    });

    expect(tooltipEntries.map((entry) => [entry.roleId, entry.effortLabel])).toEqual([
      ["orchestrator", "High"],
      ["coder", null],
    ]);
  });

  it("extracts effort via descriptor role, fallback option IDs, and Extra High choice label", () => {
    const customId = ProviderInstanceId.make("custom");
    const customRoleModel = {
      slug: "custom-reasoner",
      name: "Custom Reasoner",
      isCustom: true,
      capabilities: {
        optionDescriptors: [
          {
            id: "custom_think_budget",
            label: "Think budget",
            type: "select" as const,
            role: "reasoning" as const,
            options: [{ id: "tier_4", label: "Extra High" }],
          },
        ],
      },
    };

    expect(
      resolveTeamRosterEffortLabel(
        createModelSelection(customId, "custom-reasoner", [
          { id: "custom_think_budget", value: "tier_4" },
        ]),
        customRoleModel,
      ),
    ).toBe("XHigh");

    expect(
      resolveTeamRosterEffortLabel(
        createModelSelection(customId, "custom-reasoner", [{ id: "variant", value: "high" }]),
        undefined,
      ),
    ).toBe("High");
    expect(
      resolveTeamRosterEffortLabel(
        createModelSelection(customId, "custom-reasoner", [{ id: "reasoning", value: "medium" }]),
        undefined,
      ),
    ).toBe("Medium");
    expect(
      resolveTeamRosterEffortLabel(
        createModelSelection(customId, "custom-reasoner", [{ id: "thinking", value: "low" }]),
        undefined,
      ),
    ).toBe("Low");
    expect(
      resolveTeamRosterEffortLabel(
        createModelSelection(customId, "custom-reasoner", [
          { id: "reasoning_effort", value: "max" },
        ]),
        undefined,
      ),
    ).toBe("Max");
  });
});
