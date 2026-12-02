import type {
  AgentRole,
  AgentRoleAssignments,
  ProviderInstanceId,
  ServerConfig as EcServerConfig,
} from "@egresscode/contracts";
import { describe, expect, it } from "vite-plus/test";
import { formatMobileTeamChoiceSubtitle } from "./threadTeamSubtitle";

const formatRoleCount = (count: number) => (count === 1 ? "1 role" : `${count} roles`);

const claudeInstance = "claude-1" as ProviderInstanceId;
const codexInstance = "codex-1" as ProviderInstanceId;
const geminiInstance = "gemini-1" as ProviderInstanceId;

const providers = [
  {
    instanceId: claudeInstance,
    driver: "claudeAgent",
    models: [
      { slug: "claude-opus-4-6", name: "Claude Opus 4.6", shortName: "Opus 4.6" },
      { slug: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", shortName: "Sonnet 4.6" },
    ],
  },
  {
    instanceId: codexInstance,
    driver: "codex",
    models: [
      { slug: "gpt-5.4", name: "GPT-5.4" },
      { slug: "gpt-5.4-mini", name: "GPT-5.4 Mini" },
    ],
  },
  {
    instanceId: geminiInstance,
    driver: "antigravity",
    models: [
      { slug: "gemini-3-pro", name: "Gemini 3 Pro", shortName: "Gemini" },
      { slug: "gemini-3-flash", name: "Gemini 3 Flash", shortName: "Flash" },
    ],
  },
] as unknown as EcServerConfig["providers"];

const agentRoles: ReadonlyArray<AgentRole> = [
  { id: "coder", label: "Coder" },
  { id: "reviewer", label: "Reviewer" },
  { id: "orchestrator", label: "Orchestrator" },
  { id: "reviewer", label: "Reviewer Duplicate" },
];

describe("formatMobileTeamChoiceSubtitle", () => {
  it("returns undefined for undefined or empty roleAssignments", () => {
    expect(
      formatMobileTeamChoiceSubtitle({
        roleAssignments: undefined,
        agentRoles,
        providers,
        formatRoleCount,
      }),
    ).toBeUndefined();

    expect(
      formatMobileTeamChoiceSubtitle({
        roleAssignments: {},
        agentRoles,
        providers,
        formatRoleCount,
      }),
    ).toBeUndefined();
  });

  it("formats a single role with singular pluralization", () => {
    const roleAssignments: AgentRoleAssignments = {
      orchestrator: { instanceId: claudeInstance, model: "claude-opus-4-6" },
    };

    expect(
      formatMobileTeamChoiceSubtitle({
        roleAssignments,
        agentRoles,
        providers,
        formatRoleCount,
      }),
    ).toBe("Opus 4.6 \u00b7 1 role");
  });

  it("formats a single shared model across multiple roles without repeating it", () => {
    const roleAssignments: AgentRoleAssignments = {
      orchestrator: { instanceId: claudeInstance, model: "claude-opus-4-6" },
      coder: { instanceId: claudeInstance, model: "claude-opus-4-6" },
      reviewer: { instanceId: claudeInstance, model: "claude-opus-4-6" },
    };

    expect(
      formatMobileTeamChoiceSubtitle({
        roleAssignments,
        agentRoles,
        providers,
        formatRoleCount,
      }),
    ).toBe("Opus 4.6 \u00b7 3 roles");
  });

  it("formats two distinct models with shared teammate model deduplicated in preview", () => {
    const roleAssignments: AgentRoleAssignments = {
      orchestrator: { instanceId: claudeInstance, model: "claude-opus-4-6" },
      coder: { instanceId: codexInstance, model: "gpt-5.4" },
      reviewer: { instanceId: codexInstance, model: "gpt-5.4" },
    };

    expect(
      formatMobileTeamChoiceSubtitle({
        roleAssignments,
        agentRoles,
        providers,
        formatRoleCount,
      }),
    ).toBe("Opus 4.6 \u00b7 GPT-5.4 (3 roles)");
  });

  it("formats three distinct models without overflow", () => {
    const roleAssignments: AgentRoleAssignments = {
      orchestrator: { instanceId: claudeInstance, model: "claude-opus-4-6" },
      coder: { instanceId: codexInstance, model: "gpt-5.4" },
      reviewer: { instanceId: geminiInstance, model: "gemini-3-pro" },
      tester: { instanceId: codexInstance, model: "gpt-5.4" },
    };

    expect(
      formatMobileTeamChoiceSubtitle({
        roleAssignments,
        agentRoles,
        providers,
        formatRoleCount,
      }),
    ).toBe("Opus 4.6 \u00b7 GPT-5.4, Gemini (4 roles)");
  });

  it("formats more than three distinct models with overflow count", () => {
    const roleAssignments: AgentRoleAssignments = {
      coder: { instanceId: codexInstance, model: "gpt-5.4" },
      reviewer: { instanceId: geminiInstance, model: "gemini-3-pro" },
      planner: { instanceId: claudeInstance, model: "claude-sonnet-4-6" },
      tester: { instanceId: codexInstance, model: "gpt-5.4-mini" },
      researcher: { instanceId: geminiInstance, model: "gemini-3-flash" },
      orchestrator: { instanceId: claudeInstance, model: "claude-opus-4-6" },
    };

    expect(
      formatMobileTeamChoiceSubtitle({
        roleAssignments,
        agentRoles,
        providers,
        formatRoleCount,
      }),
    ).toBe("Opus 4.6 \u00b7 GPT-5.4, Gemini, +3 (6 roles)");
  });

  it("falls back to raw selection.model when provider or model is missing from catalog", () => {
    const roleAssignments: AgentRoleAssignments = {
      orchestrator: { instanceId: "missing-provider" as ProviderInstanceId, model: "custom-lead" },
      coder: { instanceId: claudeInstance, model: "unknown-claude-slug" },
    };

    expect(
      formatMobileTeamChoiceSubtitle({
        roleAssignments,
        agentRoles,
        providers,
        formatRoleCount,
      }),
    ).toBe("custom-lead \u00b7 unknown-claude-slug (2 roles)");
  });
});
