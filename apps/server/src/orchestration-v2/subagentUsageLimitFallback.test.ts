import { assert, describe, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type AgentRole,
  type ServerProvider,
} from "@egresscode/contracts";

import { resolveEligibleRoleFallbackSelection } from "./subagentUsageLimitFallback.ts";

const NOW_MS = Date.parse("2026-12-15T00:00:00.000Z");

function makeProvider(
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
  modelSlug: string,
): ServerProvider {
  return {
    instanceId,
    driver,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-15T00:00:00.000Z",
    models: [
      {
        slug: modelSlug,
        name: modelSlug,
        isCustom: false,
        isDefault: true,
        capabilities: null,
      },
    ],
    slashCommands: [],
    skills: [],
  };
}

describe("subagentUsageLimitFallback OpenAI billing isolation", () => {
  const codexId = ProviderInstanceId.make("codex");
  const claudeId = ProviderInstanceId.make("claudeAgent");
  const openAiCustomId = ProviderInstanceId.make("openai-team-billing");

  const providers: ReadonlyArray<ServerProvider> = [
    makeProvider(codexId, ProviderDriverKind.make("codex"), "gpt-5.4"),
    makeProvider(claudeId, ProviderDriverKind.make("claudeAgent"), "claude-sonnet-4-6"),
    makeProvider(openAiCustomId, ProviderDriverKind.make("openai"), "gpt-6.2-sol"),
  ];

  const settings = {
    ...DEFAULT_SERVER_SETTINGS,
    providerInstances: {
      ...DEFAULT_SERVER_SETTINGS.providerInstances,
      [codexId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
      [claudeId]: { driver: ProviderDriverKind.make("claudeAgent"), enabled: true },
      [openAiCustomId]: { driver: ProviderDriverKind.make("openai"), enabled: true },
    },
  };

  it("prohibits automatic failover into a named OpenAI API instance", () => {
    const role: AgentRole = {
      id: "coder",
      label: "Coder",
      prompt: "Code",
      fallbackModelSelection: { instanceId: openAiCustomId, model: "gpt-6.2-sol" },
    };
    const resolved = resolveEligibleRoleFallbackSelection({
      role,
      limitedSelection: { instanceId: codexId, model: "gpt-5.4" },
      providers,
      settings,
      projectId: null,
      nowMs: NOW_MS,
    });
    assert.isNull(resolved);
  });

  it("prohibits automatic failover out of a named OpenAI API instance", () => {
    const role: AgentRole = {
      id: "coder",
      label: "Coder",
      prompt: "Code",
      fallbackModelSelection: { instanceId: claudeId, model: "claude-sonnet-4-6" },
    };
    const resolved = resolveEligibleRoleFallbackSelection({
      role,
      limitedSelection: { instanceId: openAiCustomId, model: "gpt-6.2-sol" },
      providers,
      settings,
      projectId: null,
      nowMs: NOW_MS,
    });
    assert.isNull(resolved);
  });

  it("preserves existing Codex -> Claude subagent failover unchanged", () => {
    const role: AgentRole = {
      id: "coder",
      label: "Coder",
      prompt: "Code",
      fallbackModelSelection: { instanceId: claudeId, model: "claude-sonnet-4-6" },
    };
    const resolved = resolveEligibleRoleFallbackSelection({
      role,
      limitedSelection: { instanceId: codexId, model: "gpt-5.4" },
      providers,
      settings,
      projectId: null,
      nowMs: NOW_MS,
    });
    assert.isNotNull(resolved);
    assert.strictEqual(resolved?.selection.instanceId, claudeId);
  });

  it("prohibits cross-account OpenAI failover and fails closed when the limited OpenAI snapshot is missing", () => {
    const openAiSecondId = ProviderInstanceId.make("openai-second-billing");
    const extendedProviders = [
      ...providers,
      makeProvider(openAiSecondId, ProviderDriverKind.make("openai"), "gpt-6.2-mini"),
    ];
    const extendedSettings = {
      ...settings,
      providerInstances: {
        ...settings.providerInstances,
        [openAiSecondId]: { driver: ProviderDriverKind.make("openai"), enabled: true },
      },
    };
    const crossAccountRole: AgentRole = {
      id: "coder",
      label: "Coder",
      prompt: "Code",
      fallbackModelSelection: { instanceId: openAiSecondId, model: "gpt-6.2-mini" },
    };
    assert.isNull(
      resolveEligibleRoleFallbackSelection({
        role: crossAccountRole,
        limitedSelection: { instanceId: openAiCustomId, model: "gpt-6.2-sol" },
        providers: extendedProviders,
        settings: extendedSettings,
        projectId: null,
        nowMs: NOW_MS,
      }),
    );

    const toClaudeRole: AgentRole = {
      id: "coder",
      label: "Coder",
      prompt: "Code",
      fallbackModelSelection: { instanceId: claudeId, model: "claude-sonnet-4-6" },
    };
    // Snapshot for openai-team-billing is absent from providers, only present in settings.providerInstances.
    assert.isNull(
      resolveEligibleRoleFallbackSelection({
        role: toClaudeRole,
        limitedSelection: { instanceId: openAiCustomId, model: "gpt-6.2-sol" },
        providers: [providers[0]!, providers[1]!],
        settings,
        projectId: null,
        nowMs: NOW_MS,
      }),
    );
  });

  it("prohibits same-account model failover on native OpenAI while preserving same-account non-native failover", () => {
    const multiModelOpenAi = {
      ...makeProvider(openAiCustomId, ProviderDriverKind.make("openai"), "gpt-6.2-sol"),
      models: [
        { slug: "gpt-6.2-sol", name: "gpt-6.2-sol", isCustom: false, capabilities: null },
        { slug: "gpt-6.2-mini", name: "gpt-6.2-mini", isCustom: false, capabilities: null },
      ],
    };
    const multiModelCodex = {
      ...makeProvider(codexId, ProviderDriverKind.make("codex"), "gpt-5.4"),
      models: [
        { slug: "gpt-5.4", name: "gpt-5.4", isCustom: false, capabilities: null },
        { slug: "gpt-5.4-mini", name: "gpt-5.4-mini", isCustom: false, capabilities: null },
      ],
    };
    const sameOpenAiModelRole: AgentRole = {
      id: "coder",
      label: "Coder",
      prompt: "Code",
      fallbackModelSelection: { instanceId: openAiCustomId, model: "gpt-6.2-mini" },
    };
    assert.isNull(
      resolveEligibleRoleFallbackSelection({
        role: sameOpenAiModelRole,
        limitedSelection: { instanceId: openAiCustomId, model: "gpt-6.2-sol" },
        providers: [multiModelCodex, multiModelOpenAi],
        settings,
        projectId: null,
        nowMs: NOW_MS,
      }),
    );

    const sameCodexModelRole: AgentRole = {
      id: "coder",
      label: "Coder",
      prompt: "Code",
      fallbackModelSelection: { instanceId: codexId, model: "gpt-5.4-mini" },
    };
    const codexResolved = resolveEligibleRoleFallbackSelection({
      role: sameCodexModelRole,
      limitedSelection: { instanceId: codexId, model: "gpt-5.4" },
      providers: [multiModelCodex, multiModelOpenAi],
      settings,
      projectId: null,
      nowMs: NOW_MS,
    });
    assert.deepStrictEqual(codexResolved?.selection, {
      instanceId: codexId,
      model: "gpt-5.4-mini",
    });
  });
});
