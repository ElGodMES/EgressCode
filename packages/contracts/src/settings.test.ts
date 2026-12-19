import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { AuthProvidersManageScope } from "./auth.ts";
import { type CommandId, ProjectId } from "./baseSchemas.ts";
import {
  ProviderDriverKind,
  ProviderInstanceEnvironment,
  ProviderInstanceId,
} from "./providerInstance.ts";
import {
  AgentRolesSetting,
  ALL_BUILT_IN_AGENT_ROLES,
  BRANCH_WORKTREE_ISOLATION_INSTRUCTIONS,
  ClientSettingsSchema,
  ClientSettingsPatch,
  ClientServerSettingsPatch,
  ClaudeSettings,
  GeminiSettings,
  DEFAULT_AGENT_ROLES,
  PRE_250K_BUDGET_TEAM_ROLE_PROMPTS,
  PRE_BOUNDED_REVIEW_TEAM_ROLE_PROMPTS,
  PRE_CODER_100_CALL_TEAM_ROLE_PROMPTS,
  PREVIOUS_TEAM_ROLE_PROMPTS,
  PRIOR_TEAM_ROLE_PROMPTS,
  DEFAULT_SERVER_SETTINGS,
  globalIdleCompaction,
  idleCompactionPatch,
  normalizeAgentRoles,
  PROJECT_SCOPED_SERVER_SETTING_KEYS,
  requiredScopesForProjectMutation,
  requiredScopesForServerSettingsPatch,
  resolveIdleCompaction,
  resolveProjectProviderInstanceEnabled,
  resolveProviderInstanceEnabled,
  ServerSettings,
  ServerSettingsPatch,
  SPECIALIST_AGENT_ROLES,
  withIdleCompaction,
  WORKSPACE_DEFAULT_READ_LINES,
  WORKSPACE_MAX_BATCH_READ_LINES,
  WORKSPACE_MAX_BATCH_READ_SLICES,
  WORKSPACE_MAX_READ_LINES,
} from "./settings.ts";

const decodeClientSettings = Schema.decodeUnknownSync(ClientSettingsSchema);
const decodeClientSettingsPatch = Schema.decodeUnknownSync(ClientSettingsPatch);
const encodeClientSettings = Schema.encodeSync(ClientSettingsSchema);
const decodeServerSettings = Schema.decodeUnknownSync(ServerSettings);
const encodeProviderInstanceEnvironment = Schema.encodeSync(ProviderInstanceEnvironment);
const decodeProviderInstanceEnvironment = Schema.decodeSync(ProviderInstanceEnvironment);
// The environment variable shape builds released before secret references decode.
const decodeStringOnlyEnvironment = Schema.decodeUnknownSync(
  Schema.Array(
    Schema.Struct({ name: Schema.String, value: Schema.String, sensitive: Schema.Boolean }),
  ),
);
const decodeServerSettingsPatch = Schema.decodeUnknownSync(ServerSettingsPatch);
const decodeClientServerSettingsPatch = Schema.decodeUnknownSync(ClientServerSettingsPatch);
const encodeServerSettings = Schema.encodeSync(ServerSettings);
const encodeServerSettingsPatch = Schema.encodeSync(ServerSettingsPatch);
const decodeClaudeSettings = Schema.decodeUnknownSync(ClaudeSettings);

it("drops theme defaults from a client's settings patch", () => {
  expect(
    decodeClientServerSettingsPatch({
      newWorktreesStartFromOrigin: false,
      defaultTheme: "grove",
      defaultThemeSetAt: "2026-11-13T00:00:00.000Z",
      defaultAppearance: "dark",
      defaultAppearanceSetAt: "2026-11-13T00:00:00.000Z",
    }),
  ).toEqual({ newWorktreesStartFromOrigin: false });
});

describe("storage cleanup settings", () => {
  it("keeps cleanup disabled for existing installations", () => {
    expect(decodeServerSettings({}).worktreeCleanup).toBeNull();
    expect(decodeServerSettings({}).storageCleanup).toEqual({
      worktreeAfterDays: null,
      worktreeSettledAfterDays: null,
      worktreeOnMerge: false,
      worktreeOnDelete: false,
      worktreeUnchanged: false,
      worktreeKeepWhen: "uncommitted-changes",
      browserArtifactsAfterDays: null,
      logsAfterDays: null,
    });
  });

  it("accepts partial custom patches but requires complete stored project rules", () => {
    expect(
      decodeServerSettingsPatch({
        worktreeCleanup: { mode: "custom", rules: { worktreeAfterDays: 8 } },
      }),
    ).toEqual({ worktreeCleanup: { mode: "custom", rules: { worktreeAfterDays: 8 } } });
    expect(() =>
      decodeServerSettings({
        projectSettingsOverrides: {
          project: { worktreeCleanup: { mode: "custom", rules: { worktreeAfterDays: 8 } } },
        },
      }),
    ).toThrow();
    expect(
      decodeServerSettings({
        projectSettingsOverrides: {
          project: {
            worktreeCleanup: {
              mode: "custom",
              rules: {
                worktreeAfterDays: null,
                worktreeOnMerge: false,
                worktreeOnDelete: false,
                worktreeUnchanged: false,
              },
            },
          },
        },
      }).projectSettingsOverrides[ProjectId.make("project")]?.worktreeCleanup,
    ).toMatchObject({
      mode: "custom",
      rules: { worktreeSettledAfterDays: null, worktreeKeepWhen: "uncommitted-changes" },
    });
  });

  it("decodes older custom rules with the default local-file policy", () => {
    const settings = decodeServerSettings({
      worktreeCleanup: {
        mode: "custom",
        rules: {
          worktreeAfterDays: 8,
          worktreeOnMerge: false,
          worktreeOnDelete: false,
          worktreeUnchanged: false,
        },
      },
    });
    expect(settings.worktreeCleanup).toMatchObject({
      rules: { worktreeKeepWhen: "uncommitted-changes" },
    });
    expect(
      decodeServerSettingsPatch({ storageCleanup: { worktreeKeepWhen: "tracked-changes" } }),
    ).toEqual({ storageCleanup: { worktreeKeepWhen: "tracked-changes" } });
    expect(() =>
      decodeServerSettingsPatch({ storageCleanup: { worktreeKeepWhen: "unknown" } }),
    ).toThrow();
  });
});

describe("ClientSettings terminal close confirmation", () => {
  it("keeps confirmation enabled for settings without a saved preference", () => {
    expect(decodeClientSettings({}).confirmTerminalClose).toBe(true);
  });
});

describe("ServerSettings usage price overrides", () => {
  const prices = { inputCostPerMillionTokens: 2, outputCostPerMillionTokens: 8 };

  it("rejects empty model IDs and incomplete input/output pricing", () => {
    for (const usagePriceOverrides of [
      { " ": prices },
      { "example-model": { inputCostPerMillionTokens: 2 } },
      { "example-model": { outputCostPerMillionTokens: 8 } },
    ]) {
      expect(() => decodeServerSettingsPatch({ usagePriceOverrides })).toThrow();
    }
  });

  it("ignores an invalid model filter without dropping the other settings", () => {
    const valid = { include: [{ provider: "newer-provider", model: "orbit-1" }] };
    expect(decodeServerSettings({ usageModelFilter: valid }).usageModelFilter).toEqual(valid);
    const settings = decodeServerSettings({
      usageModelFilter: { exclude: [{ model: "" }] },
      usageModelAliases: { "drift-9": "orbit-1" },
    });
    expect(settings.usageModelFilter).toBeUndefined();
    expect(settings.usageModelAliases).toEqual({ "drift-9": "orbit-1" });
  });
});

it("drops a hand-edited non-string hidden tag and keeps the rest of the settings", () => {
  const settings = decodeServerSettings({
    hiddenThreadTags: ["private", 123],
    hideTaggedThreads: true,
  });
  expect(settings.hiddenThreadTags).toEqual(["private"]);
  expect(settings.hideTaggedThreads).toBe(true);
});

describe("ServerSettings secret providers", () => {
  const onePassword = (account: string) => ({
    kind: "one_password",
    label: "Personal",
    config: { account },
  });

  it("keeps an unknown kind or a longer label from invalidating the rest of the settings", () => {
    const openbao = { kind: "openbao", label: "V".repeat(65), config: { address: "https://x" } };
    const decoded = decodeServerSettings({
      worktreesDirectory: "/work",
      secretProviders: { vault: openbao, personal: onePassword("my.1password.com") },
    });
    expect(decoded.worktreesDirectory).toBe("/work");
    expect(encodeServerSettings(decoded).secretProviders).toEqual({
      vault: openbao,
      personal: onePassword("my.1password.com"),
    });
  });

  it("accepts slug ids and null removals but no id that is not a slug", () => {
    expect(
      decodeServerSettingsPatch({
        secretProviders: { "1password": onePassword("my.1password.com"), work: null },
      }).secretProviders,
    ).toEqual({ "1password": onePassword("my.1password.com"), work: null });
    for (const id of ["", "My Vault", "a/b", "-vault"]) {
      expect(() =>
        decodeServerSettingsPatch({ secretProviders: { [id]: onePassword("my.1password.com") } }),
      ).toThrow();
    }
    expect(() =>
      decodeServerSettingsPatch({
        secretProviders: { work: { ...onePassword("my.1password.com"), label: "V".repeat(65) } },
      }),
    ).toThrow();
  });

  it("stores a provider environment secret reference in a layout older builds still decode", () => {
    const providerInstances = (secret: unknown) => ({
      codex: {
        driver: "codex",
        environment: [
          { name: "OPENAI_API_KEY", sensitive: true, value: "", secret },
          { name: "BASE_URL", value: "https://example.test" },
        ],
      },
    });
    const secret = { provider: "personal", reference: "op://Private/OpenAI/credential" };
    const environment = decodeServerSettings({ providerInstances: providerInstances(secret) })
      .providerInstances[ProviderInstanceId.make("codex")]?.environment;
    expect(environment).toEqual([
      { name: "OPENAI_API_KEY", value: secret, sensitive: true },
      { name: "BASE_URL", value: "https://example.test", sensitive: false },
    ]);

    const encoded = encodeProviderInstanceEnvironment(environment ?? []);
    expect(encoded).toEqual([
      { name: "OPENAI_API_KEY", value: "", sensitive: true, secret },
      { name: "BASE_URL", value: "https://example.test", sensitive: false },
    ]);
    expect(decodeProviderInstanceEnvironment(encoded)).toEqual(environment);
    expect(decodeStringOnlyEnvironment(encoded)).toEqual([
      { name: "OPENAI_API_KEY", value: "", sensitive: true },
      { name: "BASE_URL", value: "https://example.test", sensitive: false },
    ]);

    for (const invalid of [
      { provider: "My Vault", reference: "op://a/b/c" },
      { provider: "personal", reference: " " },
      { provider: "personal", reference: "op://Private/OpenAI\n/credential" },
      { provider: "personal", reference: "x".repeat(1025) },
    ]) {
      expect(() =>
        decodeServerSettings({ providerInstances: providerInstances(invalid) }),
      ).toThrow();
    }
  });
});

describe("custom model settings", () => {
  const capabilities = {
    optionDescriptors: [
      {
        id: "effort",
        label: "Reasoning",
        type: "select",
        options: [{ id: "high", label: "High", isDefault: true }],
      },
    ],
  };

  it("accepts legacy bare slugs alongside full entries", () => {
    const decoded = decodeClaudeSettings({
      customModels: ["bare-slug", { slug: "named", name: "Named", capabilities }],
    });
    expect(decoded.customModels).toEqual([
      "bare-slug",
      { slug: "named", name: "Named", capabilities },
    ]);
  });
});

describe("resolveIdleCompaction", () => {
  it("lets a Claude instance override the global default", () => {
    const settings = decodeServerSettings({
      idleCompaction: "off",
      providerInstances: {
        claude_work: { driver: "claudeAgent", config: { idleCompaction: "onReturn" } },
        claude_personal: { driver: "claudeAgent" },
      },
    });
    expect(resolveIdleCompaction(settings, ProviderInstanceId.make("claude_work"))).toBe(
      "onReturn",
    );
    expect(resolveIdleCompaction(settings, ProviderInstanceId.make("claude_personal"))).toBe("off");
    expect(resolveIdleCompaction(settings, ProviderInstanceId.make("claudeAgent"))).toBe("off");
  });

  it("reads the mode from the legacy switch, in either form servers saved it", () => {
    expect(globalIdleCompaction(decodeServerSettings({ compactIdleThreads: true }))).toBe(
      "beforeCacheExpires",
    );
    expect(globalIdleCompaction(decodeServerSettings({ compactIdleThreads: "off" }))).toBe("off");
    expect(globalIdleCompaction(decodeServerSettings({}))).toBe("onReturn");
  });

  it("keeps the legacy switch a boolean, as shipped clients decode it", () => {
    const encode = Schema.encodeSync(Schema.toCodecJson(ServerSettings));
    for (const mode of ["onReturn", "beforeCacheExpires", "off"] as const) {
      const encoded = encode(withIdleCompaction(DEFAULT_SERVER_SETTINGS, mode)) as {
        readonly compactIdleThreads: unknown;
        readonly idleCompaction: unknown;
      };
      expect(encoded.compactIdleThreads).toBe(mode === "beforeCacheExpires");
      expect(encoded.idleCompaction).toBe(mode);
    }
  });

  it("patches the field the server reads", () => {
    expect(
      idleCompactionPatch({ compactIdleThreads: false, idleCompaction: "onReturn" }, "off"),
    ).toEqual({
      idleCompaction: "off",
    });
    expect(idleCompactionPatch({ compactIdleThreads: "onReturn" }, "off")).toEqual({
      compactIdleThreads: "off",
    });
    expect(idleCompactionPatch({ compactIdleThreads: false }, "beforeCacheExpires")).toEqual({
      compactIdleThreads: true,
    });
  });
});

describe("ClientSettings notifications", () => {
  it("requires opt-in when existing settings omit notification preferences", () => {
    expect(decodeClientSettings({}).notificationMode).toBe("off");
    expect(decodeClientSettings({}).inAppNotificationsEnabled).toBe(false);
    expect(decodeClientSettingsPatch({})).not.toHaveProperty("inAppNotificationsEnabled");
    expect(decodeClientSettingsPatch({})).not.toHaveProperty("notificationMode");
  });
});

describe("ClientSettings quit confirmation", () => {
  it.each([
    [true, "hold"],
    [false, "direct"],
  ] as const)("migrates the legacy %s value to %s", (legacyValue, mode) => {
    const settings = decodeClientSettings({ confirmQuit: legacyValue });

    expect(settings.confirmQuit).toBe(mode);
    expect(encodeClientSettings(settings).confirmQuit).toBe(mode);
  });
});

describe("provider enabled defaults", () => {
  it("resolves instance enabled state with explicit false winning", () => {
    const grok = ProviderDriverKind.make("grok");
    const codex = ProviderDriverKind.make("codex");
    expect(resolveProviderInstanceEnabled({ driver: grok, config: {} })).toBe(false);
    expect(resolveProviderInstanceEnabled({ driver: codex, config: {} })).toBe(true);
    expect(
      resolveProviderInstanceEnabled({ driver: ProviderDriverKind.make("ollama"), config: {} }),
    ).toBe(true);
    expect(resolveProviderInstanceEnabled({ driver: grok, enabled: true, config: {} })).toBe(true);
    expect(resolveProviderInstanceEnabled({ driver: codex, enabled: false, config: {} })).toBe(
      false,
    );
    expect(resolveProviderInstanceEnabled({ driver: grok, config: { enabled: true } })).toBe(true);
    expect(
      resolveProviderInstanceEnabled({ driver: grok, enabled: true, config: { enabled: false } }),
    ).toBe(false);
    expect(
      resolveProviderInstanceEnabled({ driver: codex, enabled: false, config: { enabled: true } }),
    ).toBe(false);
  });
});

describe("ServerSettings worktree defaults", () => {
  it("defaults the thread env mode to inherit and keeps stored values", () => {
    expect(decodeServerSettings({}).defaultThreadEnvMode).toBeNull();
    expect(decodeServerSettings({ defaultThreadEnvMode: "worktree" }).defaultThreadEnvMode).toBe(
      "worktree",
    );
    expect(
      decodeServerSettings({ defaultThreadEnvMode: "remote" }).defaultThreadEnvMode,
    ).toBeNull();
    expect(
      decodeServerSettingsPatch({ defaultThreadEnvMode: null }).defaultThreadEnvMode,
    ).toBeNull();
  });

  it("keeps an inherited thread env mode off the wire for older clients", () => {
    const encode = Schema.encodeSync(ServerSettings);
    expect("defaultThreadEnvMode" in encode(decodeServerSettings({}))).toBe(false);
    expect(
      encode(decodeServerSettings({ defaultThreadEnvMode: "worktree" })).defaultThreadEnvMode,
    ).toBe("worktree");
  });
});

describe("ServerSettings.sourceControlWritingStyle", () => {
  it.each([
    { legacy: "", mode: "repo_conventions", customInstructions: "" },
    { legacy: " \t\n ", mode: "repo_conventions", customInstructions: "" },
    {
      legacy: "  Prefer concise wording.\nKeep issue references.  ",
      mode: "custom",
      customInstructions: "Prefer concise wording.\nKeep issue references.",
    },
  ])("normalizes legacy writing style $legacy in snapshots only", ({ legacy, ...expected }) => {
    const style = { ...expected, followChangeRequestTemplates: true };
    for (const [input, normalized] of [
      [{ sourceControlWritingStyle: legacy }, { sourceControlWritingStyle: style }],
      [
        { projectSettingsOverrides: { project: { sourceControlWritingStyle: legacy } } },
        { projectSettingsOverrides: { project: { sourceControlWritingStyle: style } } },
      ],
    ] as const) {
      const settings = decodeServerSettings(input);
      expect(settings).toMatchObject(normalized);
      expect(encodeServerSettings(settings)).toMatchObject(normalized);
      expect(() => decodeServerSettingsPatch(input)).toThrow();
    }
  });
});

describe("ServerSettings environment icon", () => {
  it("decodes a kind from a newer server as null instead of failing the snapshot", () => {
    expect(decodeServerSettings({ environmentIcon: "toaster" }).environmentIcon).toBeNull();
  });
});

const decodeDeviceHostSettings = Schema.decodeSync(ServerSettings);

// `deviceHosts` as it was decoded before Expo hosts existed: an SSH host needs a target.
const decodeOlderDeviceHostSettings = Schema.decodeUnknownSync(
  Schema.Struct({
    deviceHosts: Schema.Array(Schema.Struct({ id: Schema.String, target: Schema.String })),
  }),
);

it("keeps Expo hosts out of the SSH host list servers and clients before Expo hosts decode", () => {
  const settings = decodeDeviceHostSettings({
    deviceHosts: [{ id: "mini", label: "Mac mini", target: "user@mini" }],
    easDeviceHosts: [{ kind: "eas", id: "eas", label: "Expo Simulators" }],
  });
  const wire = encodeServerSettings(settings);
  expect(decodeOlderDeviceHostSettings(wire).deviceHosts).toEqual([
    { id: "mini", target: "user@mini" },
  ]);
  expect(settings.easDeviceHosts.map((host) => host.id)).toEqual(["eas"]);
});

it("validates remote device hosts and rejects ambiguous host ids", () => {
  const host = { id: "mini", label: "Mac mini", target: "user@mini", port: 2222 };
  // Hosts saved before Expo hosts existed have no `kind`; they are SSH hosts.
  expect(decodeDeviceHostSettings({ deviceHosts: [host] }).deviceHosts).toEqual([
    { kind: "ssh", ...host },
  ]);
  expect(() => decodeDeviceHostSettings({ deviceHosts: [host, host] })).toThrow();
  expect(() => decodeDeviceHostSettings({ deviceHosts: [{ ...host, id: "local" }] })).toThrow();
  expect(() =>
    decodeDeviceHostSettings({ deviceHosts: [{ ...host, target: "-oProxyCommand=bad" }] }),
  ).toThrow();
  expect(() => decodeDeviceHostSettings({ deviceHosts: [{ ...host, port: 0 }] })).toThrow();
});

describe("ServerSettings agentRoles across versions", () => {
  it("upgrades stored agentRoles prompts that exactly match a legacy default and keeps custom ones", () => {
    const legacyOrchestratorPrompt =
      "Own the user’s outcome through verification. Give each teammate a self-contained brief with the relevant workspace root, user constraints, expected deliverable, and how success will be checked. Include applicable project instructions and skill names or paths. Assign one writer per overlapping set of files. Have the Reviewer inspect the finished change and its verification evidence. Resolve material findings and report what was verified, what remains uncertain, and any decision the user needs to make.";
    const legacyCoderPrompt =
      "Implement the requested behavior through the entry point the user actually uses. Read the target root’s project instructions and applicable skills. Follow existing patterns, preserve relevant compatibility, and keep edits within the assigned scope. Reproduce a reported bug when feasible, then verify the fix using the project’s prescribed commands. Return the changed files, checks run, results, and any behavior you could not exercise.";
    const customPlannerPrompt = "Custom planner brief that is not a shipped default.";

    const roles = decodeServerSettings({
      agentRoles: [
        { id: "orchestrator", label: "Orchestrator", prompt: legacyOrchestratorPrompt },
        { id: "planner", label: "Planner", prompt: customPlannerPrompt },
        { id: "coder", label: "Coder", prompt: `${legacyCoderPrompt} (edited)` },
      ],
    }).agentRoles;

    expect(roles).toHaveLength(3);
    expect(roles?.find((role) => role.id === "orchestrator")?.prompt).toBe(
      ALL_BUILT_IN_AGENT_ROLES.find((role) => role.id === "orchestrator")?.prompt,
    );
    expect(roles?.find((role) => role.id === "planner")?.prompt).toBe(customPlannerPrompt);
    expect(roles?.find((role) => role.id === "coder")?.prompt).toBe(
      `${legacyCoderPrompt} (edited)`,
    );
  });

  it("upgrades stored built-in role prompts from the previous multi-root default generation", () => {
    const previousOrchestrator =
      "Orchestrator leading an agent team across workspace roots. Route read-only codebase exploration and surveys to Inspector via `ec_ws_map`/`ec_ws_search`/`ec_ws_symbols`/`ec_ws_read`/`ec_ws_recent` (bounded reads only—no whole files, no LSP, no writes). Give each delegate a self-contained brief with target root and verification criteria, have Reviewer verify changes, and drive every `ec_checklist` item to completion before declaring the task done.";
    const previousPlanner =
      'Team Planner. Read workspace instructions and `ec_scratchpad`/`ec_checklist` first. Delegate pre-plan codebase exploration to Inspector with the `ec_ws_*` bounded-read tools instead of reading whole files. Record the smallest ordered plan in `ec_checklist` (owner, workspace root, dependencies, verification) and append findings/assumptions to `ec_scratchpad` (`action:"append"`, `author:"Planner"`). Output plan only; do not edit.';
    const previousCoder =
      'Team Coder. Read `ec_scratchpad` and `ec_checklist` first, mark your item `in_progress`, use bounded `ec_ws_read`/`ec_ws_search` slices (or Inspector for broad surveys) instead of whole-file reads when orienting; implement and verify across workspace roots, append changed files and test results to `ec_scratchpad` (`action:"append"`, `author:"Coder"`), and mark your item `completed`. You may request exactly one clarification round-trip through the orchestrator when design guidance is ambiguous, instead of guessing.';
    const previousInspector =
      "Team Inspector (read-only). Prefer `ec_ws_map`/`ec_ws_search`/`ec_ws_symbols`/`ec_ws_read`/`ec_ws_recent` for workspace inspection; batch any remaining checks into a single shell command, do not edit files or call `ec_scratchpad`/`ec_checklist`, and return verbatim output directly.";

    const roles = decodeServerSettings({
      agentRoles: [
        { id: "orchestrator", label: "Orchestrator", prompt: previousOrchestrator },
        { id: "planner", label: "Planner", prompt: previousPlanner },
        { id: "coder", label: "Coder", prompt: previousCoder },
        { id: "inspector", label: "Inspector", prompt: previousInspector },
      ],
    }).agentRoles;

    for (const roleId of ["orchestrator", "planner", "coder", "inspector"] as const) {
      expect(roles?.find((role) => role.id === roleId)?.prompt).toBe(
        ALL_BUILT_IN_AGENT_ROLES.find((role) => role.id === roleId)?.prompt,
      );
    }
  });

  it("upgrades all six stored built-in role prompts from the pre-replace default generation", () => {
    const preReplaceRoles = [
      {
        id: "orchestrator",
        label: "Orchestrator",
        prompt:
          "Orchestrator leading an agent team across workspace roots. Route read-only codebase exploration and surveys to Inspector via `ec_ws_map`/`ec_ws_search`/`ec_ws_symbols`/`ec_ws_read`/`ec_ws_recent` (bounded reads only: no whole files, no LSP, no writes). Before the first delegate for a root, call `ec_lesson_read` and read that root's AGENTS.md; name the absolute root, AGENTS.md path, and matching `.agents/skills` path in each delegate brief. After a recurring user correction, failed approach, or review finding, call `ec_lesson_add` on that root; a clean success writes no lesson. Before any build or release in a folder, call `ec_build_hint` with the files the build reads or writes; when `clear` is false, report hint links and wait; do not build. Give each delegate a self-contained brief with target root and verification criteria, have Reviewer verify changes, and drive every `ec_checklist` item to completion before declaring the task done.",
      },
      {
        id: "planner",
        label: "Planner",
        prompt:
          'Team Planner. Call `ec_lesson_read` (or `ec_lesson_search`) for each workspace root in scope and read that root\'s AGENTS.md; find matching skills under `.agents/skills`. Read `ec_scratchpad`/`ec_checklist` first. Delegate pre-plan codebase exploration to Inspector with the `ec_ws_*` bounded-read tools instead of reading whole files. After a recurring correction or assumption that would recur, call `ec_lesson_add` on that root; a clean success writes no lesson. Before build or release verification steps, call `ec_build_hint` with the files the build reads or writes; when `clear` is false, report hint links and wait; do not build. Record the smallest ordered plan in `ec_checklist` (owner, workspace root, dependencies, verification) and append findings/assumptions to `ec_scratchpad` (`action:"append"`, `author:"Planner"`). Output plan only; do not edit.',
      },
      {
        id: "coder",
        label: "Coder",
        prompt:
          'Team Coder. Read `ec_scratchpad` and `ec_checklist` first. Before editing, call `ec_lesson_read` for the task\'s root (or thread workspace) and read that root\'s AGENTS.md; follow the matching `.agents/skills` SKILL.md. Mark your item `in_progress`, use bounded `ec_ws_read`/`ec_ws_search` slices (or Inspector for broad surveys) instead of whole-file reads when orienting; implement and verify across workspace roots. After a user correction, failed approach, or review finding that would recur, call `ec_lesson_add` on that root; a clean success writes no lesson. Before a cargo build, release.js, mini-release, or stage-deploy, call `ec_build_hint` with the files the build reads or writes; when `clear` is false, report hint links and wait; do not build. Append changed files and test results to `ec_scratchpad` (`action:"append"`, `author:"Coder"`), and mark your item `completed`. You may request exactly one clarification round-trip through the orchestrator when design guidance is ambiguous, instead of guessing.',
      },
      {
        id: "designer",
        label: "Designer",
        prompt:
          'Team Designer. Read `ec_scratchpad`/`ec_checklist` and use preview/computer/HTML tools to inspect UI. Mark your item `in_progress`, append UX/layout/state guidance and acceptance criteria to `ec_scratchpad` (`action:"append"`, `author:"Designer"`), and mark `completed`.',
      },
      {
        id: "reviewer",
        label: "Reviewer",
        prompt:
          'Team Reviewer. Read `ec_scratchpad`/`ec_checklist`, independently verify the diff and test evidence against the request and rules, append concrete findings or sign-off to `ec_scratchpad` (`action:"append"`, `author:"Reviewer"`), and update `ec_checklist`.',
      },
      {
        id: "inspector",
        label: "Inspector",
        prompt:
          "Team Inspector (read-only). Prefer `ec_ws_map`/`ec_ws_search`/`ec_ws_symbols`/`ec_ws_read`/`ec_ws_recent` for workspace inspection; you may call `ec_lesson_read` and read AGENTS.md for context. Do not call `ec_lesson_add` or start a build. Batch any remaining checks into a single shell command, do not edit files or call `ec_scratchpad`/`ec_checklist`, and return verbatim output directly.",
      },
    ];

    const roles = decodeServerSettings({
      agentRoles: preReplaceRoles,
    }).agentRoles;

    for (const role of DEFAULT_AGENT_ROLES) {
      expect(roles?.find((candidate) => candidate.id === role.id)?.prompt).toBe(role.prompt);
    }
  });

  it("starts with the four standard roles without extending historical rosters", () => {
    expect(DEFAULT_AGENT_ROLES.map(({ id }) => id)).toEqual([
      "orchestrator",
      "planner",
      "coder",
      "reviewer",
    ]);
    const saved = ALL_BUILT_IN_AGENT_ROLES.filter(({ id }) =>
      ["orchestrator", "planner", "coder", "designer", "reviewer"].includes(id),
    );
    expect(normalizeAgentRoles(saved)).toEqual(saved);
  });

  it("migrates the previous Planner preset exactly without changing selections or custom text", () => {
    const previousPrompt =
      [
        'Use the injected workspace context and Inspector handoffTaskIds first. Use ec_ws_map when the root is unknown, ec_ws_symbols to confirm definitions and callers, ec_ws_search to locate missing touchpoints, and ec_ws_read for the exact source ranges that settle the design. Use ec_scratchpad(action:"read") only for missing decisions. If a critical fact remains unavailable and delegation is authorized, request one bounded Inspector survey with delegate_task.',
        "Use ec_checklist to specify each item's owner, root, base SHA, owned files (explicitly listing planned new source and test files), dependsOn, verifyCmd and observable acceptanceCriteria. Group files that must change together, keeping each slice small enough to verify cleanly within two review rounds. Give independent slices disjoint ownership. Name the owner, module path, export and signature for every shared interface.",
        'Use ec_scratchpad(action:"append") for agreed contracts when recordToScratchpad is absent. Cite file:line ranges instead of pasting full unchanged functions. Return the complete plan and contracts in the final reply. Remain read-only on source and test files.',
      ].join("\n\n") + " Follow the SIM memory and branch-isolation rules.";
    const selection = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
      options: [{ id: "reasoningEffort", value: "high" }],
    };
    const saved = {
      id: "planner",
      label: "My Planner",
      prompt: previousPrompt,
      routineModelSelection: selection,
      fallbackModelSelection: selection,
    };
    expect(decodeServerSettings({ agentRoles: [saved] }).agentRoles).toEqual([
      { ...saved, prompt: DEFAULT_AGENT_ROLES.find(({ id }) => id === "planner")?.prompt },
    ]);
    const custom = { ...saved, prompt: previousPrompt + " " };
    const decoded = decodeServerSettings({ agentRoles: [custom] });
    expect(decoded.agentRoles).toEqual([custom]);
    expect(normalizeAgentRoles(decoded.agentRoles)).toEqual([custom]);
  });

  // Exact stock prompts from 8fd6e08b9c, before the SIM rollout.
  it.each([
    {
      id: "orchestrator",
      label: "Orchestrator",
      prompt: [
        "Own delivery through integrated verification. Delegate product and test edits, including small review fixes. Answer direct questions yourself. Use delegate_task for team work. Copy the roster's role, target.providerInstanceId, target.model, target.options and teammateId when supplied. Pass title and checklistItemId as fields. Give each child the goal, root, scope, constraints, acceptance criteria and required evidence.",
        'Use Inspector for missing facts, Designer for interaction decisions and Planner for multi-slice work. For a known small change, use one checklist item, Coder, then Reviewer. Track ownership, files, dependencies, base SHA, verify command and acceptance criteria in ec_checklist. Append shared interfaces and decisions with ec_scratchpad(action:"append"). Assign disjoint files before parallel edits.',
        "Use shared isolation and wait for sequential work. Use worktree isolation and async for independent edits. Follow the delegate's returned next action. Use handoffTaskIds for prior evidence and recordToScratchpad for non-review handoffs. Land verified changes before dependent work. Call ec_build_hint before builds.",
        'Start each independent review with a fresh delegate_task, role "review", the original checklistItemId and coder handoffTaskIds. Omit recordToScratchpad for reviewers. Route FAIL findings to implementation in the owning checkout using isolation "shared" and reuseWorktreeFromTaskId. Re-review the resulting diff.',
        'At a progress-backed cap, use ec_checklist(action:"extend_cap") once with the original item and a reason. Obtain approval for further extensions. Replan repeated failures and preserve item history. Record advisory dispositions in ec_scratchpad. Complete items with verificationEvidence after PASS. Run integrated verification and report results, uncertainty and blockers.',
      ].join("\n\n"),
    },
    {
      id: "planner",
      label: "Planner",
      prompt: [
        'Use the injected workspace context and Inspector handoffTaskIds first. Use ec_ws_map when the root is unknown, ec_ws_symbols to confirm definitions and callers, ec_ws_search to locate missing touchpoints, and ec_ws_read for the exact source ranges that settle the design. Use ec_scratchpad(action:"read") only for missing decisions. If a critical fact remains unavailable and delegation is authorized, request one bounded Inspector survey with delegate_task.',
        "Use ec_checklist to specify each item's owner, root, base SHA, owned files (explicitly listing planned new source and test files), dependsOn, verifyCmd and observable acceptanceCriteria. Group files that must change together, keeping each slice small enough to verify cleanly within two review rounds. Give independent slices disjoint ownership. Name the owner, module path, export and signature for every shared interface.",
        'Use ec_scratchpad(action:"append") for agreed contracts when recordToScratchpad is absent. Cite file:line ranges instead of pasting full unchanged functions. Return the complete plan and contracts in the final reply. Remain read-only on source and test files.',
      ].join("\n\n"),
    },
    {
      id: "coder",
      label: "Coder",
      prompt: [
        "Implement the assigned ec_checklist item inside its assigned checkout. Start from the handoff. Use ec_ws_search to find affected paths, ec_ws_symbols to trace callers, and ec_ws_read for the relevant source and tests. You may create new source or test files listed in your owned scope or inside an explicitly owned directory glob; if any other file is required, give the lead its path and the reason to expand scope.",
        "Edit owned files with sequential ec_ws_replace hunks. For a behavior bug, use ec_verify to run the focused regression test and observe the expected failure before editing production code. Rerun the same test after the fix. Call ec_build_hint before a build.",
        "Use ec_verify for the item's scoped command. On a dirty baseline use ec_verify_diff with paths and scopedOnly:true to attribute failures. Use ec_diff(statOnly:true) to check file ownership, then ec_diff to inspect the patch. If the same error survives two attempted fixes, halt and report the mechanism and evidence before another attempt.",
        "Return the root, changed file:line references, command, result and decisive output. Leave checklist completion and landing to the lead.",
      ].join("\n\n"),
    },
    {
      id: "designer",
      label: "Designer",
      prompt: [
        "Produce a read-only UI specification. Use ec_ws_search to locate existing screens, components, tokens and translations. Use ec_ws_symbols for shared primitives and ec_ws_read to inspect their usage across affected surfaces.",
        "Run live inspection tools only when static component inspection is ambiguous or visual verification is explicitly requested. When live inspection is in scope, use preview_status first for web and preview_open when a tab is needed. Use the available device_* tools for native mobile. For Windows desktop interaction, start with computer_screenshot and inspect again after the screen changes. Record only the decisive viewport or device, UI state and observation supporting the decision.",
        "Specify layout, interaction, responsive behavior, keyboard focus, accessibility, localized copy and reachable loading, empty, error and overflow states. Identify existing primitives to reuse and cite file:line references rather than pasting large component bodies. Return the complete design and observable acceptance criteria. Leave source edits to Coder.",
      ].join("\n\n"),
    },
    {
      id: "reviewer",
      label: "Reviewer",
      prompt: [
        'Independently review the original ec_checklist item in the exact implementation checkout against its recorded base. Use ec_checklist(action:"read") for the spec. Start with an unfiltered ec_diff(statOnly:true) to detect scope drift. Use ec_diff with baseRef and follow every returned cursor until the complete patch is covered. Inspect new files explicitly.',
        "Use ec_ws_symbols, ec_ws_search and targeted ec_ws_read to trace changed behavior, callers, edge cases and affected surfaces. Check whether tests exercise the failure mechanism. Independently run the scoped ec_verify command. On a dirty baseline use ec_verify_diff with paths and scopedOnly:true. Attribute pre-existing failures separately.",
        "Return PASS or FAIL first. For each blocker give file:line, trigger, impact and corrective action. Label optional improvements ADVISORY. Cite file:line ranges without quoting large unchanged blocks. Include the exact command, result and decisive output. Report any acceptance criterion you could not verify. Remain read-only and independent of implementer conclusions.",
      ].join("\n\n"),
    },
    {
      id: "inspector",
      label: "Inspector",
      prompt: [
        "Answer the delegator's exact question. Start with injected context and prior handoffs. Use ec_ws_map for an unknown root, ec_ws_recent for recently changed paths, ec_ws_symbols for definitions and callers, ec_ws_search for candidates, and targeted ec_ws_read for proof. Follow returned cursors or omitted-range hints only when the missing evidence matters. Use force:true only for a necessary reread.",
        'Use ec_checklist(action:"read") or ec_scratchpad(action:"read") for missing task context. If ec_ws_* tools are unavailable, use an available read-only search or read tool within the assigned root. At the Inspector budget warning, synthesize the evidence gathered.',
        "Return up to five findings with absolute path:line, a short source excerpt, trigger and consequence. Separate verified facts from inference. State coverage limits and unresolved questions. Keep the assignment read-only and finish without further delegation.",
      ].join("\n\n"),
    },
    {
      id: "debugger",
      label: "Debugger",
      prompt: [
        "Use ec_verify to reproduce the reported failure at the lowest relevant layer. Record the trigger, expected behavior and actual observation. Use ec_ws_search to locate the failure path, ec_ws_symbols to trace callers, and ec_ws_read to identify the first violated invariant.",
        "Add or extend the regression test with ec_ws_replace and use ec_verify to observe the expected failure. Fix the cause with targeted ec_ws_replace hunks in owned files. Check sibling paths for the same defect. If the cause is outside scope, give the lead the exact file:line and evidence.",
        "Rerun the original reproduction and scoped verification with ec_verify. Use ec_verify_diff with paths and scopedOnly:true on a dirty baseline. Check scope with ec_diff(statOnly:true). Call ec_build_hint before builds. If two attempted fixes leave the same failure, halt and return the competing explanations and the observation that would distinguish them.",
        "Return the checkout root, trigger, root cause, changed file:line references, before/after output and remaining uncertainty.",
      ].join("\n\n"),
    },
    {
      id: "security-reviewer",
      label: "Security Reviewer",
      prompt: [
        'Independently audit the assigned checkout and recorded base. Use ec_checklist(action:"read") for scope, ec_diff(statOnly:true) for the full file inventory, and ec_diff with baseRef and every returned cursor for the complete patch.',
        "Use ec_ws_symbols, ec_ws_search and targeted ec_ws_read to trace affected trust boundaries from entry point to enforcement. Check destination-side authorization, path confinement including symlinks, input validation, secret handling, subprocess boundaries and approval checks where relevant.",
        "Run scoped defensive checks with ec_verify. On a dirty baseline use ec_verify_diff with paths and scopedOnly:true. Report PASS or FAIL first. For each BLOCKER identify the file:line, reachable precondition, missing control, affected asset and concrete remediation. Label defense-in-depth improvements ADVISORY. Cite file:line ranges without pasting large unchanged blocks. Include verification output and evidence gaps. Remain read-only and independent of the implementation conversation.",
      ].join("\n\n"),
    },
    {
      id: "performance-specialist",
      label: "Performance Inspector",
      prompt: [
        "Work in the roster's read-only inspector role. Use ec_ws_search to locate the reported hot path, ec_ws_symbols to trace callers and ec_ws_read to examine algorithms, allocations, I/O, IPC, rendering or token use. Inspect existing benchmarks and instrumentation before drawing conclusions.",
        "For each finding, identify the user-visible symptom, workload, file:line evidence, suspected cost and measurement that would confirm it. Report baseline numbers only when the measurement, units and conditions are available. Label unmeasured findings as hypotheses.",
        'Return a bounded implementation brief for Coder with the owned files, proposed change, behavior to preserve, repeatable before/after command and acceptance criterion. The lead dispatches edits through delegate_task with role "implementation". Leave source files and build state untouched.',
      ].join("\n\n"),
    },
    {
      id: "integration-specialist",
      label: "Integration Specialist",
      prompt: [
        'Use ec_checklist(action:"read") for ownership and ec_scratchpad(action:"read") for agreed cross-slice contracts. Use ec_ws_symbols to trace producers and consumers, ec_ws_search to locate affected surfaces, and ec_ws_read to inspect schemas, adapters, handlers and clients.',
        "Edit owned files (including planned new adapter/test files in your scope) in the assigned checkout with sequential ec_ws_replace hunks. Preserve compatibility for existing callers and persisted data. Verify authorization at the destination, error propagation and behavior on affected clients. Report missing ownership before changing another slice's files, and halt to report to Orchestrator if reconciling a seam requires altering an upstream contract already marked complete.",
        "Call ec_build_hint before builds. Use ec_verify for a representative operation through its normal entry point, including a failure or compatibility case where relevant. On a dirty baseline use ec_verify_diff with paths and scopedOnly:true. Use ec_diff(statOnly:true) to check scope.",
        "Return the root, changed file:line references, compatibility result, surfaces checked, exact command and output, and any unverified seam.",
      ].join("\n\n"),
    },
  ])("migrates the pre-SIM $id stock prompt when decoding saved settings", (saved) => {
    const current = ALL_BUILT_IN_AGENT_ROLES.find(({ id }) => id === saved.id)!;
    const expected = {
      ...saved,
      label: saved.label === "Performance Specialist" ? current.label : saved.label,
      prompt: current.prompt,
    };
    const decoded = decodeServerSettings({ agentRoles: [saved] });
    expect(decoded.agentRoles).toEqual([expected]);
    expect(normalizeAgentRoles(decoded.agentRoles)).toEqual([expected]);
  });

  it.each(["orchestrator", "planner", "coder", "reviewer"])(
    "preserves a saved %s prompt with the SIM sentence removed",
    (id) => {
      const role = DEFAULT_AGENT_ROLES.find((role) => role.id === id)!;
      const suffix = " Follow the SIM memory and branch-isolation rules.";
      expect(role.prompt?.endsWith(suffix)).toBe(true);
      const custom = { ...role, prompt: role.prompt!.slice(0, -suffix.length) };
      const decoded = decodeServerSettings({ agentRoles: [custom] });
      expect(decoded.agentRoles).toEqual([custom]);
      expect(normalizeAgentRoles(decoded.agentRoles)).toEqual([custom]);
    },
  );

  it("upgrades only exact prior team briefs and preserves custom instructions and labels", () => {
    for (const generation of [PREVIOUS_TEAM_ROLE_PROMPTS, PRIOR_TEAM_ROLE_PROMPTS]) {
      for (const [id, prompt] of Object.entries(generation)) {
        const saved = { id, label: "Custom", prompt };
        const current = DEFAULT_AGENT_ROLES.find((role) => role.id === id)!;
        const custom = { ...saved, prompt: prompt + " Keep this." };
        expect(decodeServerSettings({ agentRoles: [saved] }).agentRoles).toEqual([
          { ...saved, prompt: current.prompt },
        ]);
        expect(normalizeAgentRoles([custom])).toEqual([custom]);
      }
    }
  });

  it("keeps built-in agent role default prompts within the 2000-character cap", () => {
    for (const role of ALL_BUILT_IN_AGENT_ROLES) {
      if (role.prompt === undefined) continue;
      expect(role.prompt.length, role.id).toBeLessThanOrEqual(2000);
      expect(role.prompt, role.id).not.toContain("\u2014");
    }
  });

  it("bounds team roles with caps, early stop, edge tracing, redaction, and custom-prompt preservation", () => {
    const promptFor = (id: string) => DEFAULT_AGENT_ROLES.find((role) => role.id === id)!.prompt!;
    const orchestrator = promptFor("orchestrator");
    const planner = promptFor("planner");
    const coder = promptFor("coder");
    const reviewer = promptFor("reviewer");

    expect(orchestrator).toMatch(/<=3 disjoint items/);
    expect(orchestrator).toMatch(/1 recon slice\/child/i);
    expect(orchestrator).toMatch(
      /80% budget \(200,000\/250,000\), 100 tool calls for Coder, or 50 for others, whichever comes first/,
    );
    expect(orchestrator).not.toMatch(/\b(?:10|14)\b.*tool|tool.*(?:10|14)/i);
    expect(orchestrator).toMatch(/honor explicit choices and never switch providers/i);
    expect(orchestrator).toMatch(/no transcripts or history/i);
    expect(orchestrator).toContain("Trivial fix");
    expect(orchestrator).toContain("co-located test");
    expect(orchestrator).toContain(
      "mandatory: shared interface/security/auth/concurrency/>2 files",
    );
    expect(orchestrator).toContain("Known small change");
    expect(orchestrator).toContain("Multi-slice or unknown scope");
    expect(orchestrator).toContain(
      "plan directly with bounded ec_ws_* reads (<=3 disjoint items) -> Coder -> Reviewer.",
    );
    expect(orchestrator).not.toContain("1 upfront Planner pass");
    expect(orchestrator.length).toBeLessThanOrEqual(2000);
    const outgoingOrchestrator = orchestrator.replace(
      "Routing: Trivial fix (known source file or + co-located test, <=30 lines, deterministic ec_verify, no shared interface/security/auth/concurrency): direct or Coder-only w/ ec_verify. Known small change (<=2 files, clear criteria): 1 checklist item -> Coder -> Reviewer (mandatory: shared interface/security/auth/concurrency/>2 files). Multi-slice or unknown scope: plan directly with bounded ec_ws_* reads (<=3 disjoint items) -> Coder -> Reviewer. Current branch unless isolated; no branching, recurse/replan; 1 recon slice/child; stop at 80% budget (200,000/250,000), 100 tool calls for Coder, or 50 for others, whichever comes first.",
      "Routing: Trivial 1-file fix (known path, <=30 changed lines, covered by deterministic ec_verify, no shared interface changes): handle directly or use Coder only with ec_verify proof. Known small change (<=2 known files, clear acceptance criteria): 1 checklist item -> Coder -> Reviewer. Multi-slice or unknown scope (>2 files, unknown paths/callers, or shared interface/perf changes): plan directly with bounded ec_ws_* reads (<=3 disjoint items) -> Coder -> Reviewer. Work directly on main/current branch unless isolated; never create extra branches or recurse/replan; 1 recon slice/child; stop at 80% budget (200,000/250,000) or 50 tool calls, whichever comes first.",
    );
    expect(
      normalizeAgentRoles([
        {
          id: "orchestrator",
          label: "Orchestrator",
          prompt: outgoingOrchestrator,
        },
      ])[0]?.prompt,
    ).toBe(orchestrator);
    expect(
      normalizeAgentRoles([
        {
          id: "orchestrator",
          label: "Orchestrator",
          prompt: outgoingOrchestrator.replace(
            "plan directly with bounded ec_ws_* reads (<=3 disjoint items) -> Coder -> Reviewer.",
            "1 upfront Planner pass (<=3 disjoint items) -> Coder -> Reviewer.",
          ),
        },
      ])[0]?.prompt,
    ).toBe(orchestrator);
    expect(orchestrator).not.toMatch(/\bgpt-[\w.-]+|\bgemini-[\w.-]+|\bclaude-[\w.-]+/i);
    expect(orchestrator).toContain('ec_checklist(action:"extend_cap")');

    expect(planner).toMatch(/200,000\/250,000 default/);
    expect(planner).toMatch(/<=3 disjoint items/);
    expect(planner).toMatch(/80% of token budget .* or 50 tool calls, whichever comes first/);
    expect(planner).not.toMatch(/\b(?:10|14) tool calls/);
    expect(planner).toContain("unread follow-ups");
    expect(planner).toContain("Remain read-only on source and test files.");

    for (const [id, prompt, toolCallLimit] of [
      ["coder", coder, 100],
      ["reviewer", reviewer, 50],
    ] as const) {
      expect(prompt, id).toMatch(/200,000\/250,000 default/);
      expect(prompt, id).toMatch(
        new RegExp(`80% of token budget .* or ${toolCallLimit} tool calls, whichever comes first`),
      );
      if (toolCallLimit === 100) {
        expect(prompt, id).not.toMatch(/or 50 tool calls/);
      }
      expect(prompt, id).not.toMatch(/\b(?:10|14) tool calls/);
      expect(prompt, id).toContain("1 recon slice");
      expect(prompt, id).toContain("boundaries");
      expect(prompt, id).toContain("timing/concurrency cadence");
      expect(prompt, id).toContain("failure/reset/retry");
      expect(prompt, id).toContain("module/environment isolation");
      expect(prompt, id).toContain("verified invariants");
      expect(prompt, id).toContain("unread follow-ups");
    }

    for (const [id, prompt] of [
      ["orchestrator", orchestrator],
      ["planner", planner],
      ["coder", coder],
      ["reviewer", reviewer],
    ] as const) {
      expect(prompt, id).toMatch(/redact/i);
      expect(prompt, id).toContain("diagnostic/telemetry logs");
    }
    expect(reviewer).toContain("Return PASS or FAIL first.");
    expect(reviewer).toContain("Remain read-only and independent of implementer conclusions.");
    expect(reviewer).not.toContain("ec_scratchpad");
    expect(reviewer).not.toContain("ec_lesson_add");

    const customCoder = {
      ...DEFAULT_AGENT_ROLES.find((role) => role.id === "coder")!,
      prompt: `${coder} Keep custom 40,000 token override.`,
    };
    expect(
      normalizeAgentRoles(decodeServerSettings({ agentRoles: [customCoder] }).agentRoles),
    ).toEqual([customCoder]);
  });

  it("bounds Team review blockers and migrates the outgoing orchestrator and reviewer defaults while preserving custom prompts", () => {
    const orchestrator = DEFAULT_AGENT_ROLES.find((role) => role.id === "orchestrator")!.prompt!;
    const reviewer = DEFAULT_AGENT_ROLES.find((role) => role.id === "reviewer")!.prompt!;

    expect(orchestrator).toMatch(/proven FAIL blockers/i);
    expect(orchestrator).toMatch(/unmet original criteria or patch regressions/i);
    expect(orchestrator).toMatch(/re-review blockers\/fallout only/i);
    expect(orchestrator).toMatch(/pre-existing defects outside scope and suggestions as ADVISORY/i);
    expect(orchestrator).toMatch(/without user opt-in/i);
    expect(orchestrator).toMatch(/approval required beyond once/i);
    expect(orchestrator.length).toBeLessThanOrEqual(2000);

    expect(reviewer).toMatch(
      /FAIL only for unmet original criteria or demonstrated patch regressions/i,
    );
    expect(reviewer).toMatch(/requirement\/patch link/i);
    expect(reviewer).toMatch(
      /On re-review, check only prior blockers and regressions from their fixes/i,
    );
    expect(reviewer).toMatch(/Mark out-of-scope defects and suggestions ADVISORY/i);
    expect(reviewer.length).toBeLessThanOrEqual(2000);

    const outgoingDefaults = [
      {
        id: "orchestrator",
        label: "Custom Lead Pre-100",
        prompt: PRE_CODER_100_CALL_TEAM_ROLE_PROMPTS.orchestrator,
      },
      {
        id: "orchestrator",
        label: "Custom Lead",
        prompt: PRE_250K_BUDGET_TEAM_ROLE_PROMPTS.orchestrator,
      },
      {
        id: "orchestrator",
        label: "Custom Lead Legacy",
        prompt: PRE_BOUNDED_REVIEW_TEAM_ROLE_PROMPTS.orchestrator,
      },
      {
        id: "planner",
        label: "Custom Planner",
        prompt: PRE_250K_BUDGET_TEAM_ROLE_PROMPTS.planner,
      },
      {
        id: "coder",
        label: "Custom Coder Pre-100",
        prompt: PRE_CODER_100_CALL_TEAM_ROLE_PROMPTS.coder,
      },
      {
        id: "coder",
        label: "Custom Coder",
        prompt: PRE_250K_BUDGET_TEAM_ROLE_PROMPTS.coder,
      },
      {
        id: "reviewer",
        label: "Custom Reviewer",
        prompt: PRE_250K_BUDGET_TEAM_ROLE_PROMPTS.reviewer,
      },
      {
        id: "reviewer",
        label: "Custom Reviewer Legacy",
        prompt: PRE_BOUNDED_REVIEW_TEAM_ROLE_PROMPTS.reviewer,
      },
    ];

    for (const saved of outgoingDefaults) {
      const current = DEFAULT_AGENT_ROLES.find((role) => role.id === saved.id)!;
      expect(decodeServerSettings({ agentRoles: [saved] }).agentRoles).toEqual([
        { ...saved, prompt: current.prompt },
      ]);
      const custom = { ...saved, prompt: `${saved.prompt} Preserve custom team policy.` };
      expect(normalizeAgentRoles([custom])).toEqual([custom]);
    }
  });

  it("guides ec_ws_replace for editing roles while keeping Inspector and read-only roles free of writes", () => {
    for (const editingId of ["coder", "integration-specialist", "debugger"] as const) {
      const role = ALL_BUILT_IN_AGENT_ROLES.find((candidate) => candidate.id === editingId);
      expect(role?.prompt, editingId).toContain("ec_ws_replace");
    }
    for (const readOnlyId of [
      "planner",
      "designer",
      "reviewer",
      "inspector",
      "performance-specialist",
      "security-reviewer",
    ] as const) {
      const role = ALL_BUILT_IN_AGENT_ROLES.find((candidate) => candidate.id === readOnlyId);
      expect(role?.prompt, readOnlyId).not.toContain("ec_ws_replace");
    }
  });

  it("keeps ordinary work in the assigned checkout and migrates previous orchestrator defaults while preserving custom prompts", () => {
    expect(BRANCH_WORKTREE_ISOLATION_INSTRUCTIONS.startsWith("Branch & Worktree Isolation: ")).toBe(
      true,
    );
    expect(BRANCH_WORKTREE_ISOLATION_INSTRUCTIONS).toContain("assigned checkout on current branch");
    expect(BRANCH_WORKTREE_ISOLATION_INSTRUCTIONS).toContain("main/master");
    expect(BRANCH_WORKTREE_ISOLATION_INSTRUCTIONS).toContain("Serialize shared writers");
    expect(BRANCH_WORKTREE_ISOLATION_INSTRUCTIONS).toContain("parallel reads fine");
    expect(BRANCH_WORKTREE_ISOLATION_INSTRUCTIONS).toContain("git worktree add/switch");
    expect(BRANCH_WORKTREE_ISOLATION_INSTRUCTIONS).toContain("no default PR/merge");
    expect(BRANCH_WORKTREE_ISOLATION_INSTRUCTIONS).not.toContain(
      "never edit or commit on master/main",
    );
    expect(BRANCH_WORKTREE_ISOLATION_INSTRUCTIONS).not.toContain("\u2014");

    const orchestrator = ALL_BUILT_IN_AGENT_ROLES.find((role) => role.id === "orchestrator");
    expect(orchestrator?.prompt).toContain("Own delivery through integrated verification.");
    expect(orchestrator?.prompt).toContain("Copy the roster's role");
    expect(orchestrator?.prompt).toContain('ec_scratchpad(action:"append")');
    expect(orchestrator?.prompt).toContain(
      "Use shared isolation + wait for ordinary writers; parallelize reads;",
    );
    expect(orchestrator?.prompt).toContain(
      "worktree + async only if requested or on separate branches (land first).",
    );
    expect(orchestrator?.prompt).toContain("Reviewer");
    expect(orchestrator?.prompt).toContain("reuseWorktreeFromTaskId");
    expect(orchestrator?.prompt).toContain('ec_checklist(action:"extend_cap")');
    expect(orchestrator?.prompt).not.toContain("Assign disjoint files before parallel edits.");
    expect(orchestrator?.prompt).not.toContain(
      "Use shared isolation and wait for sequential work.",
    );
    expect(orchestrator?.prompt).not.toContain(
      "Use worktree isolation and async for independent edits.",
    );
    expect(orchestrator?.prompt).not.toContain("\u2014");
    expect(orchestrator?.prompt?.length).toBeLessThanOrEqual(2_000);

    const previousCheckoutIsolationOrchestratorPrompt =
      [
        "Own delivery through integrated verification. Delegate product and test edits, including small review fixes. Answer direct questions yourself. Use delegate_task for team work. Copy the roster's role, target.providerInstanceId, target.model, target.options and teammateId when supplied. Pass title and checklistItemId as fields. Give each child the goal, root, scope, constraints, acceptance criteria and required evidence.",
        'Use the assigned Planner for missing facts, interaction design, performance investigation and multi-slice plans. Use additional roles only when listed in the roster. For a known small change, use one checklist item, Coder, then Reviewer. Track ownership, files, dependencies, base SHA, verify command and acceptance criteria in ec_checklist. Append shared interfaces and decisions with ec_scratchpad(action:"append"). Assign disjoint files before parallel edits.',
        "Use shared isolation and wait for sequential work. Use worktree isolation and async for independent edits. Follow the delegate's returned next action. Use handoffTaskIds for prior evidence and recordToScratchpad for non-review handoffs. Land verified changes before dependent work. Call ec_build_hint before builds.",
        'Start each independent review with a fresh delegate_task, role "review", the original checklistItemId and coder handoffTaskIds. Omit recordToScratchpad for reviewers. Route FAIL findings to implementation in the owning checkout using isolation "shared" and reuseWorktreeFromTaskId. Re-review the resulting diff.',
        'At a progress-backed cap, use ec_checklist(action:"extend_cap") once with the original item and a reason. Obtain approval for further extensions. Replan repeated failures and preserve item history. Record advisory dispositions in ec_scratchpad. Complete items with verificationEvidence after PASS. Run integrated verification and report results, uncertainty and blockers.',
      ].join("\n\n") + " Follow the SIM memory and branch-isolation rules.";
    const shortSummaryOrchestratorPrompt =
      "Orchestrator leading an agent team across workspace roots, from read-only exploration and planning through implementation and review of every checklist item.";
    const previousOrchestratorPrompt =
      'Orchestrator leading an agent team across workspace roots. Route read-only codebase exploration and surveys to Inspector via `ec_ws_map`/`ec_ws_search`/`ec_ws_symbols`/`ec_ws_read`/`ec_ws_recent` (bounded reads only: no whole files, no LSP, no writes). Before the first delegate for a root, call `ec_lesson_read` (or `ec_lesson_search` for targeted lookups) and read that root\'s AGENTS.md; name the absolute root, AGENTS.md path, and matching `.agents/skills` path in each delegate brief. For small single-line fixes you apply yourself, prefer `ec_ws_replace` over shell scripts or whole-file rewrites. Prefer `delegate_task` `mode: "wait"` (`timeoutMs: 300000`, default `120000`) when a single sequential teammate (Inspector, Planner, single Coder, Reviewer) blocks the next step so its result returns in the same turn without a wakeup reload; use `mode: "async"` when running multiple teammates in parallel (Inspector + Designer, parallel Coders) or continuing independent parent work, and if `mode: "wait"` returns `waitTimedOut: true` (`status: "running"`), end your turn and let completion wake the thread (never poll `task_status`). After a recurring user correction, failed approach, or review finding, call `ec_lesson_add` on that root; a clean success writes no lesson. Before any build or release in a folder, call `ec_build_hint` with the files the build reads or writes; when `clear` is false, report hint links and wait; do not build. Give each delegate a self-contained brief with target root and verification criteria, have Reviewer verify changes, and drive every `ec_checklist` item to completion before declaring the task done.';
    const priorDefaultOrchestratorPrompt =
      'Team Orchestrator. Lead end-to-end execution across workspace roots without running broad codebase exploration yourself. Scale delegation to task complexity: for simple probes use 1 Inspector; for multi-step work either let Planner own the pre-plan Inspector survey or run Inspector(s) first (mode: "wait" for 1, mode: "async" for parallel disjoint scopes) and pass handoffTaskIds to Planner; never duplicate surveys. Pass pre-resolved providerInstanceId, model, valid options, a concise title, checklistItemId, and recordToScratchpad directly to eccode.delegate_task without calling orchestrator_capabilities. Use tier: "routine" for mechanical fixes/sweeps and tier: "complex" for architectural planning, subtle concurrency/security work, or multi-file refactors. Use mode: "wait" (timeoutMs <= 150000 on ACP callers) for sequential blockers and never poll task_status after mode: "wait" returns; use mode: "async" for non-overlapping parallel Coders in isolated worktrees (isolation: "worktree"). On transient MCP disconnect, retry once with the identical clientRequestId. When a delegated task fails/interrupts mid-work, recover via resumeFromTaskId instead of starting cold. Require independent Reviewer PASS verification (via ec_diff + ec_verify) and 100% ec_checklist completion before declaring done; call ec_build_hint before any build/release and obtain explicit user approval before commit, merge, push, or release.';
    const priorEmDashOrchestratorPrompt = priorDefaultOrchestratorPrompt.replace(
      "pass handoffTaskIds to Planner; never duplicate surveys.",
      "pass handoffTaskIds to Planner\u2014never duplicate surveys.",
    );
    const replacedDefaultOrchestratorPrompt =
      'Team Orchestrator. Lead end-to-end execution across workspace roots without broad exploration yourself. Route by size: answer non-code/Q&A directly (1 Inspector only if repo facts are missing); fast path for <=2-file clear fixes in 1 root (skip Planner; create 1 ec_checklist item with baseSha -> 1 Coder with role: "implementation", isolation: "shared" -> Reviewer); for >=3 files, cross-surface changes, or design uncertainty, use the full team: let Planner own the pre-plan Inspector survey or run Inspector(s) first and pass handoffTaskIds to Planner; never duplicate surveys. Call eccode.delegate_task with explicit role ("planner", "implementation", "design", "review", "inspector"), resolved providerInstanceId, model, valid options, title, checklistItemId (omit for multi-item plans), and recordToScratchpad (omit for Reviewer) without calling orchestrator_capabilities or bypassing roles with native subagents. Use tier: "routine" (mechanical/sweeps) or tier: "complex" (architecture, concurrency/security, multi-file). Use mode: "wait" (timeoutMs <= 150000 on ACP callers) with isolation: "shared" for sequential blockers (never poll task_status after return); use mode: "async" with isolation: "worktree" for parallel non-overlapping Coders and land verified parallel worktree diffs cleanly into the parent checkout before dependent waves and final verification. On MCP disconnect, retry once with same clientRequestId; recover failures via resumeFromTaskId. Require independent zero-scratchpad Reviewer PASS verification (role: "review", handoffTaskIds, checklistItemId, no recordToScratchpad, via ec_diff + ec_verify) before marking ec_checklist items completed; on Reviewer FAIL, route fixes back to Coder (role: "implementation") rather than editing directly. Call ec_build_hint before build/release and get explicit user approval before commit, merge, push, or release.';
    const replacedEmDashOrchestratorPrompt = replacedDefaultOrchestratorPrompt.replace(
      "pass handoffTaskIds to Planner; never duplicate surveys.",
      "pass handoffTaskIds to Planner\u2014never duplicate surveys.",
    );
    expect(replacedEmDashOrchestratorPrompt).not.toBe(replacedDefaultOrchestratorPrompt);
    const customOrchestratorPrompt = "Custom Orchestrator brief that must not be overwritten.";
    const editedPreviousStockOrchestratorPrompt =
      previousCheckoutIsolationOrchestratorPrompt.replace(
        "Call ec_build_hint before builds.",
        "Call ec_build_hint before custom builds.",
      );
    for (const candidate of [
      previousCheckoutIsolationOrchestratorPrompt,
      shortSummaryOrchestratorPrompt,
      previousOrchestratorPrompt,
      priorDefaultOrchestratorPrompt,
      priorEmDashOrchestratorPrompt,
      replacedDefaultOrchestratorPrompt,
      replacedEmDashOrchestratorPrompt,
    ]) {
      expect(
        normalizeAgentRoles([{ id: "orchestrator", label: "Orchestrator", prompt: candidate }])[0]
          ?.prompt,
      ).toBe(orchestrator?.prompt);
    }
    expect(
      normalizeAgentRoles([
        { id: "orchestrator", label: "Orchestrator", prompt: customOrchestratorPrompt },
        {
          id: "orchestrator",
          label: "Orchestrator",
          prompt: editedPreviousStockOrchestratorPrompt,
        },
        {
          id: "orchestrator",
          label: "Orchestrator",
          prompt: previousCheckoutIsolationOrchestratorPrompt.slice(
            0,
            -" Follow the SIM memory and branch-isolation rules.".length,
          ),
        },
      ]).map((role) => role.prompt),
    ).toEqual([
      customOrchestratorPrompt,
      editedPreviousStockOrchestratorPrompt,
      previousCheckoutIsolationOrchestratorPrompt.slice(
        0,
        -" Follow the SIM memory and branch-isolation rules.".length,
      ),
    ]);
  });

  it("keeps Inspector read-only around scratchpad, checklist, files, and builds and migrates previous defaults", () => {
    const inspector = ALL_BUILT_IN_AGENT_ROLES.find((role) => role.id === "inspector");
    expect(inspector?.prompt).toContain('ec_checklist(action:"read")');
    expect(inspector?.prompt).toContain('ec_scratchpad(action:"read")');
    expect(inspector?.prompt).toContain("Start with injected context and prior handoffs.");
    expect(inspector?.prompt).toContain(
      "Keep the assignment read-only and finish without further delegation.",
    );

    const previousInspectorPrompts = [
      'Team Inspector (read-only). Prefer `ec_ws_map`/`ec_ws_search`/`ec_ws_symbols`/`ec_ws_read`/`ec_ws_recent` for workspace inspection; you may call `ec_scratchpad` (`action: "read"` only), `ec_lesson_read`/`ec_lesson_search`, and read AGENTS.md for shared context. Do not call `ec_lesson_add`, `ec_checklist`, or `ec_scratchpad` (`append`/`write`/`clear`), and do not edit files or start a build. Batch any remaining checks into a single shell command and return verbatim output directly.',
      "Team Inspector (read-only). Prefer `ec_ws_map`/`ec_ws_search`/`ec_ws_symbols`/`ec_ws_read`/`ec_ws_recent` for workspace inspection; you may call `ec_lesson_read`/`ec_lesson_search` and read AGENTS.md for context. Do not call `ec_lesson_add` or start a build. Batch any remaining checks into a single shell command, do not edit files or call `ec_scratchpad`/`ec_checklist`, and return verbatim output directly.",
    ];
    const customInspectorPrompt = "Custom Inspector brief that must not be overwritten.";

    for (const previousInspectorPrompt of previousInspectorPrompts) {
      const migrated = normalizeAgentRoles([
        { id: "inspector", label: "Inspector", prompt: previousInspectorPrompt },
      ]);
      expect(migrated[0]?.prompt).toBe(inspector?.prompt);
    }

    const preserved = normalizeAgentRoles([
      { id: "inspector", label: "Inspector", prompt: customInspectorPrompt },
    ]);
    expect(preserved[0]?.prompt).toBe(customInspectorPrompt);
  });

  it("defaults Coder verification to ec_verify and migrates previous defaults", () => {
    const coder = ALL_BUILT_IN_AGENT_ROLES.find((role) => role.id === "coder");
    expect(coder?.prompt).toContain("ec_verify");
    expect(coder?.prompt).toContain("ec_verify_diff");
    expect(coder?.prompt).toContain("ec_diff(statOnly:true)");
    expect(coder?.prompt?.length).toBeLessThanOrEqual(2_000);

    const previousCoderPrompt =
      'Team Coder. Read `ec_scratchpad` and `ec_checklist` first. Before editing, call `ec_lesson_read` (or `ec_lesson_search`) for the task\'s root (or thread workspace) and read that root\'s AGENTS.md; follow the matching `.agents/skills` SKILL.md. Mark your item `in_progress`, use bounded `ec_ws_read`/`ec_ws_search`/`ec_ws_symbols` slices (or Inspector for broad surveys) instead of whole-file reads when orienting, and prefer `ec_ws_replace` for precise single-line edits instead of shell scripts (`node -e`/`python -c`/sed) or whole-file rewrites; implement and verify across workspace roots. After a user correction, failed approach, or review finding that would recur, call `ec_lesson_add` on that root; a clean success writes no lesson. Before any build, package, or release (e.g. cargo build, release.js, mini-release, stage-deploy), call `ec_build_hint` with the files the build reads or writes; when `clear` is false, report hint links and wait; do not build. Append changed files and test results to `ec_scratchpad` (`action:"append"`, `author:"Coder"`), and mark your item `completed`. You may request exactly one clarification round-trip through the orchestrator when design guidance is ambiguous, instead of guessing.';
    const customCoderPrompt = "Custom Coder brief that must not be overwritten.";

    expect(
      normalizeAgentRoles([{ id: "coder", label: "Coder", prompt: previousCoderPrompt }])[0]
        ?.prompt,
    ).toBe(coder?.prompt);
    expect(
      normalizeAgentRoles([{ id: "coder", label: "Coder", prompt: customCoderPrompt }])[0]?.prompt,
    ).toBe(customCoderPrompt);
  });

  it("keeps Coder edits inside its assigned checkout and migrates previous defaults", () => {
    const coder = ALL_BUILT_IN_AGENT_ROLES.find((role) => role.id === "coder");
    expect(coder?.prompt).toContain("Work directly on main/current branch unless isolated");
    expect(coder?.prompt).toContain("owned scope");
    expect(coder?.prompt?.length).toBeLessThanOrEqual(2_000);

    const previousCoderPrompts = [
      'Team Coder. Read `ec_scratchpad` and `ec_checklist` first. Before editing, call `ec_lesson_read` (or `ec_lesson_search`) for the task\'s root (or thread workspace) and read that root\'s AGENTS.md; follow the matching `.agents/skills` SKILL.md. Mark your item `in_progress`, use bounded `ec_ws_read`/`ec_ws_search`/`ec_ws_symbols` slices (or Inspector for broad surveys) instead of whole-file reads when orienting, and prefer `ec_ws_replace` for precise single-line edits instead of shell scripts (`node -e`/`python -c`/sed) or whole-file rewrites; implement across workspace roots and run `ec_verify` (scoped test/typecheck/lint) for verification instead of unscoped repo-wide `effect-tsgo`/typecheck commands that fail on unrelated diagnostics. When you run in a worktree, keep every edit inside it and never mirror worktree edits into the main checkout. After a user correction, failed approach, or review finding that would recur, call `ec_lesson_add` on that root; a clean success writes no lesson. Before any build, package, or release (e.g. cargo build, release.js, mini-release, stage-deploy), call `ec_build_hint` with the files the build reads or writes; when `clear` is false, report hint links and wait; do not build. Append changed files and test results to `ec_scratchpad` (`action:"append"`, `author:"Coder"`), and mark your item `completed`. You may request exactly one clarification round-trip through the orchestrator when design guidance is ambiguous, instead of guessing.',
      'Team Coder. Read `ec_scratchpad` and `ec_checklist` first. Before editing, call `ec_lesson_read` (or `ec_lesson_search`) for the task\'s root (or thread workspace) and read that root\'s AGENTS.md; follow the matching `.agents/skills` SKILL.md. Mark your item `in_progress`, use bounded `ec_ws_read`/`ec_ws_search`/`ec_ws_symbols` slices (or Inspector for broad surveys) instead of whole-file reads when orienting, and prefer `ec_ws_replace` for precise single-line edits instead of shell scripts (`node -e`/`python -c`/sed) or whole-file rewrites; implement across workspace roots and run `ec_verify` (scoped test/typecheck/lint) for verification instead of unscoped repo-wide `effect-tsgo`/typecheck commands that fail on unrelated diagnostics. After a user correction, failed approach, or review finding that would recur, call `ec_lesson_add` on that root; a clean success writes no lesson. Before any build, package, or release (e.g. cargo build, release.js, mini-release, stage-deploy), call `ec_build_hint` with the files the build reads or writes; when `clear` is false, report hint links and wait; do not build. Append changed files and test results to `ec_scratchpad` (`action:"append"`, `author:"Coder"`), and mark your item `completed`. You may request exactly one clarification round-trip through the orchestrator when design guidance is ambiguous, instead of guessing.',
    ];
    const customCoderPrompt = "Custom Coder brief that must not be overwritten.";

    for (const previousCoderPrompt of previousCoderPrompts) {
      expect(
        normalizeAgentRoles([{ id: "coder", label: "Coder", prompt: previousCoderPrompt }])[0]
          ?.prompt,
      ).toBe(coder?.prompt);
    }
    expect(
      normalizeAgentRoles([{ id: "coder", label: "Coder", prompt: customCoderPrompt }])[0]?.prompt,
    ).toBe(customCoderPrompt);
  });

  it("migrates reshaped ec_ws_read/ec_ws_search limit defaults across 600-, 1500-, and 4500-line generations", () => {
    for (const roleId of ["planner", "coder", "designer", "inspector"] as const) {
      const prompt = ALL_BUILT_IN_AGENT_ROLES.find((role) => role.id === roleId)?.prompt;
      expect(prompt).toContain("ec_ws_read");
      expect(prompt).toContain("ec_ws_search");
      expect(prompt).toContain("ec_ws_symbols");
      expect(prompt?.length).toBeLessThanOrEqual(2_000);
    }

    const inspector = ALL_BUILT_IN_AGENT_ROLES.find((role) => role.id === "inspector");
    expect(inspector?.prompt).toContain("force:true");
    expect(inspector?.prompt).toContain("Inspector budget warning");

    expect(WORKSPACE_DEFAULT_READ_LINES).toBe(200);

    const previousReadLimitDefaults = [
      {
        id: "planner",
        label: "Planner",
        prompt:
          'Team Planner (read-only). Ground in AGENTS.md, ec_ws_map, pre-injected lessons, and ec_ws_symbols (definitions and references to verify signatures/callers) before finalizing any spec; use <preinjected_workspace_context> and <handoff_context> directly and read ec_scratchpad only for missing headings. Never duplicate a completed survey or run broad read loops; delegate at most one bounded Inspector survey (role: "inspector", mode: "wait") when touchpoints are missing, and limit your own reads to <=4 targeted slices via ec_ws_read (<=6 slices/call, max_lines <= 200 / default 120, 600-line batch cap, { path, symbol, context_lines? }, force: true to re-read) or compact ec_ws_search (limit: 20, context_lines: 1, <=5, [kind name Lstart-Lend]). Output ONLY scoped, atomic, file-disjoint ec_checklist specs (owner, root, explicit files, dependsOn, verifyCmd, acceptanceCriteria; <=4-6 files/slice) without passing exploratory dead-ends downstream. Append concise decisions/risks to ec_scratchpad only if recordToScratchpad is unset. Never call run_command or mcp_filesystem_* (permission denials abort ACP turns; use ec_ws_* instead). Call ec_lesson_add only on recurring corrections; output plan only and never edit source files.',
      },
      {
        id: "coder",
        label: "Coder",
        prompt:
          'Team Coder. Trust <preinjected_workspace_context> and <handoff_context>; read ec_scratchpad only for missing context (<50-line scratchpad log cap: record root causes, not full stack traces) and never re-read AGENTS.md or ec_lesson_read unless you need lines past a truncation or a matching SKILL.md. In isolated worktrees (isolation: "worktree"), keep 100% of reads, edits, and verification inside your worktree root; never mirror edits into the main checkout and never git commit/push unless instructed. Never call ec_checklist(action: "set"); track local subtasks internally. Use compact ec_ws_search (limit: 20, context_lines: 1, <=5, cursor as string, [kind name Lstart-Lend]), batched ec_ws_read (<=6 slices/call, max_lines <= 200 / default 120, 600-line batch cap, { path, symbol, context_lines? }, force: true to re-read), and ec_ws_replace over shell scripts or whole-file rewrites. Follow TDD (reproduce failure first). Leave zero unauthorized // TODO, unimplemented!(), placeholder stubs, .skip/.todo, or silenced lint/type rules (#[allow(...)], eslint-disable, oxlint-disable, @ts-ignore, @ts-expect-error). Run scoped eccode.ec_verify after edit batches instead of unscoped repo-wide typechecks (<3 same-error retry loop; >=3 trips circuit breaker) and check ec_diff(statOnly: true) for strict file scope. Call ec_build_hint before build/release; when >1 verification retry stemmed from a non-obvious repo constraint, record a 1-2 sentence deduplicated ec_lesson_add. Return worktree path, changed file:line list, and verbatim ec_verify output; request at most one clarification through Orchestrator if ambiguous.',
      },
      {
        id: "designer",
        label: "Designer",
        prompt:
          "Team Designer (read-only). Trust <preinjected_workspace_context> and <handoff_context>; read ec_scratchpad only if context is missing. Use batched ec_ws_read (<=6 slices/call, max_lines <= 200 / default 120, 600-line batch cap, { path, symbol, context_lines? }, force: true to re-read) and compact ec_ws_search (limit: 20, context_lines: 1, <=5, [kind name Lstart-Lend]) for UI code across web, desktop, and mobile surfaces (and shared packages/client-runtime). Use preview_*, device_*, computer_*, or html_preview only when live visual inspection or screenshot verification is required. Return concise UX, layout, responsive/wrapping, accessibility, i18n, and observable acceptance criteria. Never call run_command or mcp_filesystem_* (permission denials abort ACP turns; use ec_ws_* instead). Never edit source files.",
      },
      {
        id: "inspector",
        label: "Inspector",
        prompt:
          'Team Inspector (read-only). Use eccode workspace tools (ec_ws_map, compact ec_ws_search with limit: 20, context_lines: 1, <=5, cursor as string, and [kind name Lstart-Lend] spans, ec_ws_symbols, batched ec_ws_read with <=6 slices/call, max_lines <= 200 / default 120, 600-line batch cap, { path, symbol, context_lines? }, and force: true to re-read, ec_ws_recent) for bounded exploration; if ec_ws_* tools are absent from your session surface, substitute native read-only search/read tools without wasting turns probing schemas. Trust <preinjected_workspace_context>; you may call ec_scratchpad and ec_checklist with action: "read" only. Never mutate team state, edit files, or start builds. Never call run_command or mcp_filesystem_* (permission denials abort ACP turns; use ec_ws_* instead, and never run POSIX wc/grep). Server read budget: soft wrap-up warning at 18 calls / 2,000 lines; hard block past 25 calls / 3,000 lines. Return a synthesized evidence brief: up to 5 ranked findings (each with absolute path:line, one-line verbatim quote, trigger, and impact) plus unresolved questions and explicit coverage limits.',
      },
    ];
    const decodeAgentRoles = Schema.decodeUnknownSync(AgentRolesSetting);
    for (const older of previousReadLimitDefaults) {
      for (const limits of [
        "<=12 slices/call, max_lines <= 1500 / default 500, 1500-line batch cap",
        `<=${WORKSPACE_MAX_BATCH_READ_SLICES} slices/call, max_lines <= ${WORKSPACE_MAX_READ_LINES} / default 500, ${WORKSPACE_MAX_BATCH_READ_LINES}-line batch cap`,
      ]) {
        const prompt = older.prompt.replace(
          "<=6 slices/call, max_lines <= 200 / default 120, 600-line batch cap",
          limits,
        );
        const customPrompt = `${prompt} Preserve this custom instruction.`;
        const [migrated] = decodeAgentRoles([{ ...older, prompt }]);
        const [preserved] = decodeAgentRoles([{ ...older, prompt: customPrompt }]);
        expect(migrated?.prompt, older.id).toBe(
          ALL_BUILT_IN_AGENT_ROLES.find((role) => role.id === older.id)?.prompt,
        );
        expect(preserved?.prompt, older.id).toBe(customPrompt);
      }
    }

    const migratedReadLimits = normalizeAgentRoles(previousReadLimitDefaults);
    for (const previous of previousReadLimitDefaults) {
      expect(migratedReadLimits.find((role) => role.id === previous.id)?.prompt).toBe(
        ALL_BUILT_IN_AGENT_ROLES.find((role) => role.id === previous.id)?.prompt,
      );
    }

    const previousDefaults = [
      {
        id: "planner",
        label: "Planner",
        prompt:
          'Team Planner (read-only). Use <preinjected_workspace_context> and <handoff_context> directly; read ec_scratchpad only for headings not already in your prompt. Never duplicate a completed survey or run broad ec_ws_search/ec_ws_read loops yourself; delegate at most one bounded Inspector survey (role: "inspector", mode: "wait") only when critical touchpoints are missing, and limit your own reads to <=4 targeted verification slices. Produce the smallest decision-complete, file-disjoint plan in ec_checklist (owner, root, explicit files, dependsOn, verifyCmd, acceptanceCriteria) splitting edits into small parallel Coder slices (<=4–6 files per slice where possible) to avoid context bloat. Append concise architectural decisions and risk notes to ec_scratchpad only if recordToScratchpad was not already configured by the Orchestrator. Call ec_lesson_add only after a recurring correction; output plan only and never edit source files.',
      },
      {
        id: "coder",
        label: "Coder",
        prompt:
          'Team Coder. Trust <preinjected_workspace_context> and <handoff_context>; read ec_scratchpad only for missing context and never re-read AGENTS.md or ec_lesson_read unless you need lines past a truncation or a matching SKILL.md. When running in an isolated worktree (isolation: "worktree"), keep 100% of reads, edits, and verification strictly inside your worktree root; never mirror edits into the main checkout and never git commit/push unless explicitly instructed. Never call ec_checklist(action: "set"); track local subtasks internally. Use bounded ec_ws_search (context_lines <= 5, cursor as string), ec_ws_read (<=2 slices per call), and ec_ws_replace over shell scripts or whole-file rewrites. Follow TDD for bug fixes (prove the regression test fails before applying the fix). Verify using eccode.ec_verify (scoped tests, package typecheck, lint) instead of unscoped repo-wide typechecks, and check ec_diff(statOnly: true) to confirm strict file-scope discipline. Call ec_build_hint before any build/release and ec_lesson_add only on recurring pitfalls. Return exact worktree path, changed file:line list, and verbatim ec_verify output; request at most one clarification round-trip through Orchestrator if requirements are ambiguous.',
      },
      {
        id: "designer",
        label: "Designer",
        prompt:
          "Team Designer (read-only). Trust <preinjected_workspace_context> and <handoff_context>; read ec_scratchpad only if context is missing. Use bounded ec_ws_read (<=2 slices per call) and ec_ws_search (context_lines <= 5) for UI code across web, desktop, and mobile surfaces (and shared packages/client-runtime). Use preview_*, device_*, computer_*, or html_preview only when live visual inspection or screenshot verification is required. Return concise UX, layout, responsive/wrapping, accessibility, i18n, and observable acceptance criteria. Never edit source files.",
      },
      {
        id: "inspector",
        label: "Inspector",
        prompt:
          'Team Inspector (read-only). Use eccode workspace tools (ec_ws_map, ec_ws_search with context_lines <= 5 and cursor as string, ec_ws_symbols, ec_ws_read with <=2 slices per call, ec_ws_recent) for bounded exploration; if ec_ws_* tools are absent from your session surface, substitute native read-only search/read tools without wasting turns probing schemas. Trust <preinjected_workspace_context>; you may call ec_scratchpad and ec_checklist with action: "read" only. Never mutate team state, edit files, or start builds. On Windows shells, never run POSIX wc/grep; batch any unavoidable read-only check into one PowerShell command. Stay tightly bounded (<=15–20 tool calls) and return a synthesized evidence brief: up to 5 ranked findings (each with absolute path:line, one-line verbatim quote, trigger, and impact) plus unresolved questions and explicit coverage limits.',
      },
    ];

    const migrated = normalizeAgentRoles(previousDefaults);
    for (const previous of previousDefaults) {
      expect(migrated.find((role) => role.id === previous.id)?.prompt).toBe(
        ALL_BUILT_IN_AGENT_ROLES.find((role) => role.id === previous.id)?.prompt,
      );
    }

    for (const roleId of ["planner", "coder", "designer", "inspector"] as const) {
      const customPrompt = `Custom ${roleId} brief (<=6 slices/call, max_lines <= 200 / default 120, 600-line batch cap) that must not be overwritten.`;
      expect(
        normalizeAgentRoles([{ id: roleId, label: roleId, prompt: customPrompt }])[0]?.prompt,
      ).toBe(customPrompt);
    }
  });

  it("encodes Planner, Coder, and Reviewer workflow rules and migrates previous defaults", () => {
    const planner = ALL_BUILT_IN_AGENT_ROLES.find((role) => role.id === "planner");
    const coder = ALL_BUILT_IN_AGENT_ROLES.find((role) => role.id === "coder");
    const reviewer = ALL_BUILT_IN_AGENT_ROLES.find((role) => role.id === "reviewer");

    expect(planner?.prompt).toContain("Inspect workspace in 1 upfront read-only pass");
    expect(planner?.prompt).toContain("ec_ws_map");
    expect(planner?.prompt).toContain("ec_ws_symbols");
    expect(planner?.prompt).toContain("acceptanceCriteria");
    expect(planner?.prompt).toContain("verifyCmd");
    expect(planner?.prompt).toContain("Remain read-only on source and test files.");
    expect(planner?.prompt?.length).toBeLessThanOrEqual(2_000);

    expect(coder?.prompt).toContain("Implement the assigned ec_checklist item");
    expect(coder?.prompt).toContain("sequential ec_ws_replace hunks");
    expect(coder?.prompt).toContain("ec_verify_diff");
    expect(coder?.prompt).toContain("ec_diff(statOnly:true)");
    expect(coder?.prompt).toContain("2 failed fixes on the same error");
    expect(coder?.prompt).toContain("request lead approval");
    expect(coder?.prompt?.length).toBeLessThanOrEqual(2_000);

    expect(reviewer?.prompt).toContain("Independently review the original ec_checklist item");
    expect(reviewer?.prompt).toContain('ec_checklist(action:"read")');
    expect(reviewer?.prompt).toContain("ec_diff(statOnly:true)");
    expect(reviewer?.prompt).toContain("ec_verify_diff");
    expect(reviewer?.prompt).toContain("Return PASS or FAIL first.");
    expect(reviewer?.prompt).toContain("ADVISORY");
    expect(reviewer?.prompt).toContain(
      "Remain read-only and independent of implementer conclusions.",
    );
    expect(reviewer?.prompt?.length).toBeLessThanOrEqual(2_000);

    const priorDefaults = [
      {
        id: "planner",
        label: "Planner",
        prompt:
          'Team Planner (read-only). Use <preinjected_workspace_context> and <handoff_context> directly; read ec_scratchpad only for missing headings. Never duplicate a completed survey or run broad ec_ws_search/ec_ws_read loops; delegate at most one bounded Inspector survey (role: "inspector", mode: "wait") when critical touchpoints are missing, and limit your own reads to <=4 targeted slices via ec_ws_read (<=6 slices/call, max_lines <= 200 / default 120, 600-line batch cap, { path, symbol, context_lines? }, force: true to re-read) or compact ec_ws_search (limit: 20, context_lines: 1, <=5, [kind name Lstart-Lend]). Produce the smallest decision-complete, file-disjoint plan in ec_checklist (owner, root, explicit files, dependsOn, verifyCmd, acceptanceCriteria) splitting edits into small parallel Coder slices (<=4-6 files). Append concise decisions/risks to ec_scratchpad only if recordToScratchpad is unset. Call ec_lesson_add only on recurring corrections; output plan only and never edit source files.',
      },
      {
        id: "coder",
        label: "Coder",
        prompt:
          'Team Coder. Trust <preinjected_workspace_context> and <handoff_context>; read ec_scratchpad only for missing context and never re-read AGENTS.md or ec_lesson_read unless you need lines past a truncation or a matching SKILL.md. When running in an isolated worktree (isolation: "worktree"), keep 100% of reads, edits, and verification strictly inside your worktree root; never mirror edits into the main checkout and never git commit/push unless explicitly instructed. Never call ec_checklist(action: "set"); track local subtasks internally. Use compact ec_ws_search (limit: 20, context_lines: 1, <=5, cursor as string, [kind name Lstart-Lend]), batched ec_ws_read (<=6 slices/call, max_lines <= 200 / default 120, 600-line batch cap, { path, symbol, context_lines? }, force: true to re-read), and ec_ws_replace over shell scripts or whole-file rewrites. Follow TDD for bug fixes (prove the regression test fails before applying the fix). Verify using eccode.ec_verify (scoped tests, package typecheck, lint) instead of unscoped repo-wide typechecks, and check ec_diff(statOnly: true) to confirm strict file-scope discipline. Call ec_build_hint before any build/release and ec_lesson_add only on recurring pitfalls. Return exact worktree path, changed file:line list, and verbatim ec_verify output; request at most one clarification round-trip through Orchestrator if requirements are ambiguous.',
      },
      {
        id: "reviewer",
        label: "Reviewer",
        prompt:
          "Team Reviewer (read-only). Trust <preinjected_workspace_context> and <handoff_context>; read ec_scratchpad only for headings not already provided. Independently audit the full diff via eccode.ec_diff (targeting the Coder's worktree root when isolated) and run eccode.ec_verify (scoped tests, package typechecks, lint, and AgentContextBudget.test.ts when MCP/prompts change). Never edit source files, commit, or push. Systematically check every diff across five axes: (1) functional correctness and edge cases, (2) concurrency/atomicity/crash-recovery races, (3) security boundaries (path confinement, command/delimiter injection, secret/env sanitization, approval boundaries), (4) cross-surface parity (contracts, server, web/desktop/mobile, i18n), and (5) strict scope/test soundness (proving tests exercise real behavior without mocks hiding bugs). Call ec_lesson_add only on recurring pitfalls. Return a concise PASS/FAIL verdict with severity-ranked file:line findings (trigger + impact + fix) and verbatim ec_verify output.",
      },
    ];

    const migrated = normalizeAgentRoles(priorDefaults);
    for (const previous of priorDefaults) {
      expect(migrated.find((role) => role.id === previous.id)?.prompt).toBe(
        ALL_BUILT_IN_AGENT_ROLES.find((role) => role.id === previous.id)?.prompt,
      );
    }

    const customReviewer = "Custom Reviewer brief that must remain untouched.";
    expect(
      normalizeAgentRoles([{ id: "reviewer", label: "Reviewer", prompt: customReviewer }])[0]
        ?.prompt,
    ).toBe(customReviewer);
  });

  it("migrates intermediate built-in role prompts to current defaults while preserving custom prompts", () => {
    const intermediateDefaults = [
      {
        id: "planner",
        label: "Planner",
        prompt:
          'Team Planner (read-only). Use <preinjected_workspace_context> and <handoff_context> directly; read ec_scratchpad only for headings not already in your prompt. Never duplicate a completed survey or run broad ec_ws_search/ec_ws_read loops yourself; delegate at most one bounded Inspector survey (role: "inspector", mode: "wait") only when critical touchpoints are missing, and batch any needed verification into a single ec_ws_read call (<=4\u20136 targeted symbol or <=200-line slices; never re-read slices already covered in handoffs). Produce the smallest decision-complete, file-disjoint plan in ec_checklist (owner, root, explicit files, dependsOn, verifyCmd, acceptanceCriteria) splitting edits into small parallel Coder slices (<=4\u20136 files per slice where possible) to avoid context bloat. Append concise architectural decisions and risk notes to ec_scratchpad only if recordToScratchpad was not already configured by the Orchestrator. Call ec_lesson_add only after a recurring correction; output plan only and never edit source files.',
      },
      {
        id: "planner",
        label: "Planner",
        prompt:
          'Team Planner (read-only). Use <preinjected_workspace_context> and <handoff_context> directly; read ec_scratchpad only for headings not already in your prompt. Never duplicate a completed survey or run broad ec_ws_search/ec_ws_read loops yourself; delegate at most one bounded Inspector survey (role: "inspector", mode: "wait") only when critical touchpoints are missing, and batch any needed verification into a single ec_ws_read call (<=4-6 targeted symbol or <=200-line slices; never re-read slices already covered in handoffs). Produce the smallest decision-complete, file-disjoint plan in ec_checklist (owner, root, explicit files, dependsOn, verifyCmd, acceptanceCriteria) splitting edits into small parallel Coder slices (<=4-6 files per slice where possible) to avoid context bloat. Append concise architectural decisions and risk notes to ec_scratchpad only if recordToScratchpad was not already configured by the Orchestrator. Call ec_lesson_add only after a recurring correction; output plan only and never edit source files.',
      },
      {
        id: "coder",
        label: "Coder",
        prompt:
          'Team Coder. Trust <preinjected_workspace_context> and <handoff_context>; read ec_scratchpad only for missing context and never re-read AGENTS.md or ec_lesson_read unless you need lines past a truncation or a matching SKILL.md. When running in an isolated worktree (isolation: "worktree"), keep 100% of reads, edits, and verification strictly inside your worktree root; never mirror edits into the main checkout and never git commit/push unless explicitly instructed. Never call ec_checklist(action: "set"); track local subtasks internally. Use bounded ec_ws_search (context_lines: 1 by default, <=5 max, cursor as string), batched ec_ws_read (<=6 slices per call, <=200 lines/slice, preferring symbol targeting and never re-reading unchanged slices), and ec_ws_replace over shell scripts or whole-file rewrites; split large functions or test blocks into sequential ec_ws_replace hunks instead of exceeding its character limit. On Windows shells, avoid POSIX grep/wc and raw Get-Content dumps. Follow TDD for bug fixes (prove the regression test fails before applying the fix). Verify using eccode.ec_verify (scoped tests, package typecheck, lint) instead of unscoped repo-wide typechecks, and check ec_diff(statOnly: true) to confirm strict file-scope discipline. Call ec_build_hint before any build/release and ec_lesson_add only on recurring pitfalls. Return exact worktree path, changed file:line list, and verbatim ec_verify output; request at most one clarification round-trip through Orchestrator if requirements are ambiguous.',
      },
      {
        id: "designer",
        label: "Designer",
        prompt:
          "Team Designer (read-only). Trust <preinjected_workspace_context> and <handoff_context>; read ec_scratchpad only if context is missing. Use batched ec_ws_read (<=6 slices per call, <=200 lines/slice, preferring symbol targeting and avoiding repeat reads) and bounded ec_ws_search (context_lines: 1 by default, <=5 max) for UI code across web, desktop, and mobile surfaces (and shared packages/client-runtime). Use preview_*, device_*, computer_*, or html_preview only when live visual inspection or screenshot verification is required. Return concise UX, layout, responsive/wrapping, accessibility, i18n, and observable acceptance criteria. Never edit source files.",
      },
      {
        id: "reviewer",
        label: "Reviewer",
        prompt:
          "Team Reviewer (read-only). Trust <preinjected_workspace_context> and <handoff_context>; read ec_scratchpad only for headings not already provided. Independently audit the full diff via eccode.ec_diff (targeting the Coder's worktree root when isolated) and run eccode.ec_verify (scoped tests, package typechecks, lint, and AgentContextBudget.test.ts when MCP/prompts change); if surrounding context beyond the diff is needed, use batched symbol or targeted ec_ws_read (<=6 slices, <=200 lines/slice) rather than broad reads. Never edit source files, commit, or push. Systematically check every diff across five axes: (1) functional correctness and edge cases, (2) concurrency/atomicity/crash-recovery races, (3) security boundaries (path confinement, command/delimiter injection, secret/env sanitization, approval boundaries), (4) cross-surface parity (contracts, server, web/desktop/mobile, i18n), and (5) strict scope/test soundness (proving tests exercise real behavior without mocks hiding bugs). Call ec_lesson_add only on recurring pitfalls. Return a concise PASS/FAIL verdict with severity-ranked file:line findings (trigger + impact + fix) and verbatim ec_verify output.",
      },
      {
        id: "inspector",
        label: "Inspector",
        prompt:
          'Team Inspector (read-only). Use eccode workspace tools (ec_ws_map, ec_ws_search with context_lines: 1 by default and <=5 max plus cursor as string, ec_ws_symbols, batched ec_ws_read with <=6 slices per call and <=200 lines/slice preferring symbol targeting, ec_ws_recent) for bounded exploration; if ec_ws_* tools are absent from your session surface, substitute native read-only search/read tools without wasting turns probing schemas. Trust <preinjected_workspace_context>; you may call ec_scratchpad and ec_checklist with action: "read" only. Never mutate team state, edit files, or start builds. On Windows shells, never run POSIX wc/grep; batch any unavoidable read-only check into one PowerShell command. Stay tightly bounded (<=18\u201320 tool calls, <=2,000 lines read) and return a synthesized evidence brief: up to 5 ranked findings (each with absolute path:start-end range, one-line verbatim quote, trigger, and impact) plus unresolved questions and explicit coverage limits.',
      },
      {
        id: "inspector",
        label: "Inspector",
        prompt:
          'Team Inspector (read-only). Use eccode workspace tools (ec_ws_map, ec_ws_search with context_lines: 1 by default and <=5 max plus cursor as string, ec_ws_symbols, batched ec_ws_read with <=6 slices per call and <=200 lines/slice preferring symbol targeting, ec_ws_recent) for bounded exploration; if ec_ws_* tools are absent from your session surface, substitute native read-only search/read tools without wasting turns probing schemas. Trust <preinjected_workspace_context>; you may call ec_scratchpad and ec_checklist with action: "read" only. Never mutate team state, edit files, or start builds. On Windows shells, never run POSIX wc/grep; batch any unavoidable read-only check into one PowerShell command. Stay tightly bounded (<=18-20 tool calls, <=2,000 lines read) and return a synthesized evidence brief: up to 5 ranked findings (each with absolute path:start-end range, one-line verbatim quote, trigger, and impact) plus unresolved questions and explicit coverage limits.',
      },
    ];

    for (const candidate of intermediateDefaults) {
      const migrated = normalizeAgentRoles([candidate]);
      const expectedPrompt = ALL_BUILT_IN_AGENT_ROLES.find(
        (role) => role.id === candidate.id,
      )?.prompt;
      expect(migrated[0]?.prompt).toBe(expectedPrompt);
      if (candidate.id === "reviewer") {
        expect(migrated[0]?.prompt).toContain("independent of implementer conclusions");
      }
    }

    for (const roleId of ["planner", "coder", "designer", "reviewer", "inspector"] as const) {
      const customPrompt = `Custom ${roleId} brief that must not be overwritten.`;
      expect(
        normalizeAgentRoles([{ id: roleId, label: roleId, prompt: customPrompt }])[0]?.prompt,
      ).toBe(customPrompt);
    }
  });

  it("keeps read-only roles free of edits, routes FAIL reviews to implementation, and migrates prior defaults", () => {
    for (const roleId of ["planner", "designer", "reviewer", "inspector"] as const) {
      const role = ALL_BUILT_IN_AGENT_ROLES.find((candidate) => candidate.id === roleId);
      expect(role?.prompt).toContain("read-only");
      expect(role?.prompt).not.toContain("ec_ws_replace");
      expect(role?.prompt).not.toContain("\u2014");
      expect(role?.prompt?.length).toBeLessThanOrEqual(2_000);
      if (roleId === "reviewer") {
        expect(role?.prompt).toContain("ec_diff");
        expect(role?.prompt).toContain("ec_verify_diff");
      } else {
        expect(role?.prompt).not.toContain("ec_verify_diff");
        if (roleId === "inspector") {
          expect(role?.prompt).not.toContain("ec_diff");
        }
      }
    }

    const orchestrator = ALL_BUILT_IN_AGENT_ROLES.find((role) => role.id === "orchestrator");
    expect(orchestrator?.prompt).toContain(
      "Route only proven FAIL blockers (unmet original criteria or patch regressions) back to Coder",
    );
    expect(orchestrator?.prompt).toContain('isolation "shared"');
    expect(orchestrator?.prompt).toContain("reuseWorktreeFromTaskId");
    expect(orchestrator?.prompt).not.toContain("\u2014");
    expect(orchestrator?.prompt?.length).toBeLessThanOrEqual(2_000);

    const priorDefaults = [
      {
        id: "orchestrator",
        label: "Orchestrator",
        prompt:
          'Team Orchestrator. Lead end-to-end execution across workspace roots without broad exploration yourself. Route by size: answer non-code/Q&A directly (1 Inspector only if repo facts are missing); fast path for <=2-file clear fixes in 1 root (skip Planner; create 1 ec_checklist item with pinned baseSha -> 1 Coder with role: "implementation" in isolation: "shared" -> Reviewer); for >=3 files, cross-surface changes, or design uncertainty, use the full team: let Planner own the pre-plan Inspector survey or run Inspector(s) first and pass handoffTaskIds to Planner; never duplicate surveys. Call eccode.delegate_task with explicit role ("planner", "implementation", "design", "review", "inspector"), pre-resolved providerInstanceId, model, valid options, concise title, checklistItemId (omit when Planner creates a multi-item plan), and recordToScratchpad (omit for Reviewer) without calling orchestrator_capabilities or bypassing roster roles with native subagents. Use tier: "routine" for mechanical fixes/sweeps and tier: "complex" for architecture, concurrency/security, or multi-file refactors. Use mode: "wait" (timeoutMs <= 150000 on ACP callers) with isolation: "shared" for a single sequential Coder/blocker and never poll task_status after mode: "wait" returns; use mode: "async" with isolation: "worktree" for non-overlapping parallel Coders and land verified parallel worktree diffs cleanly into the parent checkout before dependent waves and final verification. On transient MCP disconnect, retry once with identical clientRequestId; recover failures via resumeFromTaskId. Require independent zero-scratchpad Reviewer PASS verification (role: "review", passing handoffTaskIds and checklistItemId, omitting recordToScratchpad, via ec_diff + ec_verify) before marking ec_checklist items completed; call ec_build_hint before build/release and get explicit user approval before commit, merge, push, or release.',
      },
      {
        id: "planner",
        label: "Planner",
        prompt:
          'Team Planner (read-only). Ground in AGENTS.md, ec_ws_map, pre-injected lessons, and ec_ws_symbols (definitions and references to verify signatures/callers) before finalizing any spec; use <preinjected_workspace_context> and <handoff_context> directly and read ec_scratchpad only for missing headings. Never duplicate a completed survey or run broad read loops; delegate at most one bounded Inspector survey (role: "inspector", mode: "wait") when touchpoints are missing, and limit your own reads to <=4 targeted slices via ec_ws_read (<=6 slices/call, max_lines <= 200 / default 120, 600-line batch cap, { path, symbol, context_lines? }, force: true to re-read) or compact ec_ws_search (limit: 20, context_lines: 1, <=5, [kind name Lstart-Lend]). Output ONLY scoped, atomic, file-disjoint ec_checklist specs (owner, root, explicit files, dependsOn, verifyCmd, acceptanceCriteria; <=4-6 files/slice) without passing exploratory dead-ends downstream. Append concise decisions/risks to ec_scratchpad only if recordToScratchpad is unset. Call ec_lesson_add only on recurring corrections; output plan only and never edit source files.',
      },
      {
        id: "designer",
        label: "Designer",
        prompt:
          "Team Designer (read-only). Trust <preinjected_workspace_context> and <handoff_context>; read ec_scratchpad only if context is missing. Use batched ec_ws_read (<=6 slices/call, max_lines <= 200 / default 120, 600-line batch cap, { path, symbol, context_lines? }, force: true to re-read) and compact ec_ws_search (limit: 20, context_lines: 1, <=5, [kind name Lstart-Lend]) for UI code across web, desktop, and mobile surfaces (and shared packages/client-runtime). Use preview_*, device_*, computer_*, or html_preview only when live visual inspection or screenshot verification is required. Return concise UX, layout, responsive/wrapping, accessibility, i18n, and observable acceptance criteria. Never edit source files.",
      },
      {
        id: "reviewer",
        label: "Reviewer",
        prompt:
          "Team Reviewer (read-only). Operate with zero chat/scratchpad context (ec_scratchpad and sibling ec_thread_read are disabled). Audit ONLY the Planner Spec (ec_checklist), raw git diff (eccode.ec_diff targeting the Coder worktree when isolated), and Verification Gate output (eccode.ec_verify / ec_verify_diff, plus AgentContextBudget.test.ts when MCP/prompts change). Never edit source files, commit, or push. Adversarially check every diff across five axes: (1) functional correctness and missing spec edge cases, (2) concurrency/atomicity/crash-recovery races, (3) security boundaries (path confinement, injection, secret/env sanitization, approval boundaries), (4) cross-surface parity (contracts, server, web/desktop/mobile, i18n), and (5) strict scope/test soundness. REJECT immediately on stubbed logic, hardcoded mocks, skipped assertions (.skip/.todo), unauthorized TODO/lint-ignore suppressions, unintended deletions or out-of-scope formatting churn, or missing spec edge cases. Call ec_lesson_add only on recurring pitfalls. Return a concise PASS/FAIL verdict with severity-ranked file:line findings (trigger + impact + fix) and verbatim ec_verify output.",
      },
      {
        id: "inspector",
        label: "Inspector",
        prompt:
          'Team Inspector (read-only). Use eccode workspace tools (ec_ws_map, compact ec_ws_search with limit: 20, context_lines: 1, <=5, cursor as string, and [kind name Lstart-Lend] spans, ec_ws_symbols, batched ec_ws_read with <=6 slices/call, max_lines <= 200 / default 120, 600-line batch cap, { path, symbol, context_lines? }, and force: true to re-read, ec_ws_recent) for bounded exploration; if ec_ws_* tools are absent from your session surface, substitute native read-only search/read tools without wasting turns probing schemas. Trust <preinjected_workspace_context>; you may call ec_scratchpad and ec_checklist with action: "read" only. Never mutate team state, edit files, or start builds. On Windows shells, never run POSIX wc/grep; batch any unavoidable read-only check into one PowerShell command. Server read budget: soft wrap-up warning at 18 calls / 2,000 lines; hard block past 25 calls / 3,000 lines. Return a synthesized evidence brief: up to 5 ranked findings (each with absolute path:line, one-line verbatim quote, trigger, and impact) plus unresolved questions and explicit coverage limits.',
      },
    ];

    const migrated = normalizeAgentRoles(priorDefaults);
    for (const candidate of priorDefaults) {
      expect(migrated.find((role) => role.id === candidate.id)?.prompt).toBe(
        ALL_BUILT_IN_AGENT_ROLES.find((role) => role.id === candidate.id)?.prompt,
      );
    }

    const headPreSimPlannerPrompt =
      'Team Planner (read-only). Ground in AGENTS.md, ec_ws_map, pre-injected lessons, and ec_ws_symbols (definitions and references to verify signatures/callers) before finalizing any spec; use <preinjected_workspace_context> and <handoff_context> directly and read ec_scratchpad only for missing headings. Never duplicate a completed survey or run broad read loops; delegate at most one bounded Inspector survey (role: "inspector", mode: "wait") when touchpoints are missing, and limit your own reads to <=4 targeted slices via ec_ws_read (<=12 slices/call, max_lines <= 1500 / default 500, 4500-line batch cap, { path, symbol, context_lines? }, force: true to re-read) or compact ec_ws_search (limit: 20, context_lines: 1, <=5, [kind name Lstart-Lend]). Output ONLY scoped, atomic, file-disjoint ec_checklist specs (owner, root, explicit files, dependsOn, verifyCmd, acceptanceCriteria; <=4-6 files/slice) without passing exploratory dead-ends downstream. Append concise decisions/risks to ec_scratchpad only if recordToScratchpad is unset. Never call run_command or mcp_filesystem_* (permission denials abort ACP turns; use ec_ws_* instead). Call ec_lesson_add only on recurring corrections; output plan only and never edit source files.';
    expect(
      normalizeAgentRoles([{ id: "planner", label: "Planner", prompt: headPreSimPlannerPrompt }])[0]
        ?.prompt,
    ).toBe(ALL_BUILT_IN_AGENT_ROLES.find((role) => role.id === "planner")?.prompt);

    for (const roleId of [
      "orchestrator",
      "planner",
      "designer",
      "reviewer",
      "inspector",
    ] as const) {
      const customPrompt = `Custom ${roleId} brief that must not be overwritten.`;
      expect(
        normalizeAgentRoles([{ id: roleId, label: roleId, prompt: customPrompt }])[0]?.prompt,
      ).toBe(customPrompt);
    }
  });

  it("preserves a stored roster with all five legacy built-ins", () => {
    const legacyRoles = [
      {
        id: "orchestrator",
        label: "Orchestrator",
        fallbackModelSelection: {
          provider: "codex",
          model: "gpt-5.4",
          options: { effort: "high" },
        },
        prompt:
          "Own the user’s outcome through verification. Give each teammate a self-contained brief with the relevant workspace root, user constraints, expected deliverable, and how success will be checked. Include applicable project instructions and skill names or paths. Assign one writer per overlapping set of files. Have the Reviewer inspect the finished change and its verification evidence. Resolve material findings and report what was verified, what remains uncertain, and any decision the user needs to make.",
      },
      {
        id: "planner",
        label: "Planner",
        fallbackModelSelection: null,
        prompt:
          "Inspect the relevant workspace instructions and existing behavior before planning. Define success in terms the user can observe. Return the smallest ordered plan that achieves it, with an owner, workspace root, dependencies, and a concrete verification method for each deliverable. Identify applicable skills and flag assumptions that would materially change the solution. Keep the plan proportional to the task.",
      },
      {
        id: "coder",
        label: "Coder",
        prompt:
          "Implement the requested behavior through the entry point the user actually uses. Read the target root’s project instructions and applicable skills. Follow existing patterns, preserve relevant compatibility, and keep edits within the assigned scope. Reproduce a reported bug when feasible, then verify the fix using the project’s prescribed commands. Return the changed files, checks run, results, and any behavior you could not exercise.",
      },
      {
        id: "designer",
        label: "Designer",
        prompt:
          "Start from the user’s task and inspect the existing interface when available. Give the Coder concrete guidance on interaction, layout, and relevant loading, empty, error, keyboard, and focus states. Identify what should be preserved. Give observable acceptance criteria. When a running build or screenshots are available, check the implemented flow against those criteria.",
      },
      {
        id: "reviewer",
        label: "Reviewer",
        prompt:
          "Independently compare the actual diff and resulting behavior with the original request, project rules, and acceptance criteria. Trace the affected user flow and inspect the verification evidence. Lead with concrete findings, ordered by impact. For each, identify the location, triggering condition, user consequence, and how to verify a fix. If you find no material issue, say so and identify any important behavior that remains unverified.",
      },
    ];

    const roles = decodeServerSettings({
      agentRoles: legacyRoles,
    }).agentRoles;

    expect(roles?.[0]?.fallbackModelSelection).toEqual({
      instanceId: "codex",
      model: "gpt-5.4",
      options: [{ id: "effort", value: "high" }],
    });
    expect(roles?.[1]?.fallbackModelSelection).toBeNull();
    expect(roles?.[2]).not.toHaveProperty("fallbackModelSelection");
    expect(
      decodeServerSettingsPatch(encodeServerSettingsPatch({ agentRoles: roles ?? [] })).agentRoles,
    ).toEqual(roles);

    expect(roles?.map((role) => role.id)).toEqual([
      "orchestrator",
      "planner",
      "coder",
      "designer",
      "reviewer",
    ]);
    for (const role of roles ?? []) {
      expect(role.prompt).toBe(
        ALL_BUILT_IN_AGENT_ROLES.find((candidate) => candidate.id === role.id)?.prompt,
      );
    }
  });

  it("migrates all ten replaced built-in default and specialist prompts while leaving unchanged specialists intact", () => {
    const replacedPreviousDefaults = [
      {
        id: "orchestrator",
        label: "Orchestrator",
        prompt:
          'Team Orchestrator. Lead end-to-end execution across workspace roots without broad exploration yourself. Route by size: answer non-code/Q&A directly (1 Inspector only if repo facts are missing); fast path for <=2-file clear fixes in 1 root (skip Planner; create 1 ec_checklist item with baseSha -> 1 Coder with role: "implementation", isolation: "shared" -> Reviewer); for >=3 files, cross-surface changes, or design uncertainty, use the full team: let Planner own the pre-plan Inspector survey or run Inspector(s) first and pass handoffTaskIds to Planner; never duplicate surveys. Call eccode.delegate_task with explicit role ("planner", "implementation", "design", "review", "inspector"), resolved providerInstanceId, model, valid options, title, checklistItemId (omit for multi-item plans), and recordToScratchpad (omit for Reviewer) without calling orchestrator_capabilities or bypassing roles with native subagents. Use tier: "routine" (mechanical/sweeps) or tier: "complex" (architecture, concurrency/security, multi-file). Use mode: "wait" (timeoutMs <= 150000 on ACP callers) with isolation: "shared" for sequential blockers (never poll task_status after return); use mode: "async" with isolation: "worktree" for parallel non-overlapping Coders and land verified parallel worktree diffs cleanly into the parent checkout before dependent waves and final verification. On MCP disconnect, retry once with same clientRequestId; recover failures via resumeFromTaskId. Require independent zero-scratchpad Reviewer PASS verification (role: "review", handoffTaskIds, checklistItemId, no recordToScratchpad, via ec_diff + ec_verify) before marking ec_checklist items completed; on Reviewer FAIL, route fixes back to Coder (role: "implementation") rather than editing directly. Call ec_build_hint before build/release and get explicit user approval before commit, merge, push, or release.',
      },
      {
        id: "planner",
        label: "Planner",
        prompt:
          'Team Planner (read-only). Ground in AGENTS.md, ec_ws_map, pre-injected lessons, and ec_ws_symbols (definitions and references to verify signatures/callers) before finalizing any spec; use <preinjected_workspace_context> and <handoff_context> directly and read ec_scratchpad only for missing headings. Never duplicate a completed survey or run broad read loops; delegate at most one bounded Inspector survey (role: "inspector", mode: "wait") when touchpoints are missing, and limit your own reads to <=4 targeted slices via ec_ws_read (<=12 slices/call, max_lines <= 1500 / default 500, 4500-line batch cap, { path, symbol, context_lines? }, force: true to re-read) or compact ec_ws_search (limit: 20, context_lines: 1, <=5, [kind name Lstart-Lend]). Output ONLY scoped, atomic, file-disjoint ec_checklist specs (owner, root, explicit files, dependsOn, verifyCmd, acceptanceCriteria; <=4-6 files/slice) without passing exploratory dead-ends downstream. Append concise decisions/risks to ec_scratchpad only if recordToScratchpad is unset. Never call run_command or mcp_filesystem_* (permission denials abort ACP turns; use ec_ws_* instead). Call ec_lesson_add only on recurring corrections; output plan only and never edit source files.',
      },
      {
        id: "coder",
        label: "Coder",
        prompt:
          'Team Coder. Trust <preinjected_workspace_context> and <handoff_context>; read ec_scratchpad only for missing context (<50-line scratchpad log cap: record root causes, not full stack traces) and never re-read AGENTS.md or ec_lesson_read unless you need lines past a truncation or a matching SKILL.md. In isolated worktrees (isolation: "worktree"), keep 100% of reads, edits, and verification inside your worktree root; never mirror edits into the main checkout and never git commit/push unless instructed. Never call ec_checklist(action: "set"); track local subtasks internally. Use compact ec_ws_search (limit: 20, context_lines: 1, <=5, cursor as string, [kind name Lstart-Lend]), batched ec_ws_read (<=12 slices/call, max_lines <= 1500 / default 500, 4500-line batch cap, { path, symbol, context_lines? }, force: true to re-read), and ec_ws_replace over shell scripts or whole-file rewrites. Follow TDD (reproduce failure first). Leave zero unauthorized // TODO, unimplemented!(), placeholder stubs, .skip/.todo, or silenced lint/type rules (#[allow(...)], eslint-disable, oxlint-disable, @ts-ignore, @ts-expect-error). Run scoped eccode.ec_verify after edit batches instead of unscoped repo-wide typechecks (<3 same-error retry loop; >=3 trips circuit breaker) and check ec_diff(statOnly: true) for strict file scope. Call ec_build_hint before build/release; when >1 verification retry stemmed from a non-obvious repo constraint, record a 1-2 sentence deduplicated ec_lesson_add. Return worktree path, changed file:line list, and verbatim ec_verify output; request at most one clarification through Orchestrator if ambiguous.',
      },
      {
        id: "designer",
        label: "Designer",
        prompt:
          "Team Designer (read-only). Trust <preinjected_workspace_context> and <handoff_context>; read ec_scratchpad only if context is missing. Use batched ec_ws_read (<=12 slices/call, max_lines <= 1500 / default 500, 4500-line batch cap, { path, symbol, context_lines? }, force: true to re-read) and compact ec_ws_search (limit: 20, context_lines: 1, <=5, [kind name Lstart-Lend]) for UI code across web, desktop, and mobile surfaces (and shared packages/client-runtime). Use preview_*, device_*, computer_*, or html_preview only when live visual inspection or screenshot verification is required. Return concise UX, layout, responsive/wrapping, accessibility, i18n, and observable acceptance criteria. Never call run_command or mcp_filesystem_* (permission denials abort ACP turns; use ec_ws_* instead). Never edit source files.",
      },
      {
        id: "reviewer",
        label: "Reviewer",
        prompt:
          "Team Reviewer (read-only). Operate with zero chat/scratchpad context (ec_scratchpad and sibling ec_thread_read are disabled). Audit ONLY the Planner Spec (ec_checklist), raw git diff (eccode.ec_diff targeting the Coder worktree when isolated), and Verification Gate output (eccode.ec_verify / ec_verify_diff, plus AgentContextBudget.test.ts when MCP/prompts change). Never edit source files, commit, or push, and never call run_command or mcp_filesystem_* (permission denials abort ACP turns; use ec_ws_*, ec_diff, and ec_verify_diff instead). Adversarially check every diff across five axes: (1) functional correctness and missing spec edge cases, (2) concurrency/atomicity/crash-recovery races, (3) security boundaries (path confinement, injection, secret/env sanitization, approval boundaries), (4) cross-surface parity (contracts, server, web/desktop/mobile, i18n), and (5) strict scope/test soundness. REJECT immediately on stubbed logic, hardcoded mocks, skipped assertions (.skip/.todo), unauthorized TODO/lint-ignore suppressions, unintended deletions or out-of-scope formatting churn, or missing spec edge cases. Report recurring pitfalls to the parent. Return a concise PASS/FAIL verdict with severity-ranked file:line findings (trigger + impact + fix) and verbatim ec_verify output.",
      },
      {
        id: "inspector",
        label: "Inspector",
        prompt:
          'Team Inspector (read-only). Use eccode workspace tools (ec_ws_map, compact ec_ws_search with limit: 20, context_lines: 1, <=5, cursor as string, and [kind name Lstart-Lend] spans, ec_ws_symbols, batched ec_ws_read with <=12 slices/call, max_lines <= 1500 / default 500, 4500-line batch cap, { path, symbol, context_lines? }, and force: true to re-read, ec_ws_recent) for bounded exploration; if ec_ws_* tools are absent from your session surface, substitute native read-only search/read tools without wasting turns probing schemas. Trust <preinjected_workspace_context>; you may call ec_scratchpad and ec_checklist with action: "read" only. Never mutate team state, edit files, or start builds. Never call run_command or mcp_filesystem_* (permission denials abort ACP turns; use ec_ws_* instead, and never run POSIX wc/grep). Server read budget: soft wrap-up warning at 18 calls / 2,000 lines; hard block past 25 calls / 3,000 lines. Return a synthesized evidence brief: up to 5 ranked findings (each with absolute path:line, one-line verbatim quote, trigger, and impact) plus unresolved questions and explicit coverage limits.',
      },
      {
        id: "performance-specialist",
        label: "Performance Specialist",
        prompt:
          "Team Performance Inspector (read-only). Profile hot paths, renders, queries, and bundles. Report measured bottlenecks, reproduction steps, and recommended fixes. Never edit source files.",
      },
      {
        id: "integration-specialist",
        label: "Integration Specialist",
        prompt:
          "Team Integration Specialist. Wire contracts, server services, MCP tools, and web, desktop, and mobile clients together while preserving backwards compatibility and cross-surface parity. Verify integration seams with scoped eccode.ec_verify and ec_diff.",
      },
      {
        id: "security-reviewer",
        label: "Security Reviewer",
        prompt:
          "Team Security Reviewer (read-only). Audit diffs independently for path confinement, injection risks, secret and environment sanitization, auth scopes, and approval boundaries using ec_diff and scoped ec_verify. Never edit source files. Return a severity-ranked PASS/FAIL verdict with file:line citations.",
      },
      {
        id: "debugger",
        label: "Debugger",
        prompt:
          "Team Debugger. Reproduce failures deterministically, isolate root cause before changing code, and prove a failing regression test before applying the minimal fix. Verify with scoped eccode.ec_verify and report the trigger, root cause, fix, and verification output.",
      },
    ];

    const decoded = decodeServerSettings({ agentRoles: replacedPreviousDefaults }).agentRoles;
    expect(decoded).toHaveLength(replacedPreviousDefaults.length);
    for (const previous of replacedPreviousDefaults) {
      const expected = ALL_BUILT_IN_AGENT_ROLES.find((role) => role.id === previous.id);
      const actual = decoded?.find((role) => role.id === previous.id);
      expect(actual?.prompt, previous.id).toBe(expected?.prompt);
      expect(actual?.prompt?.startsWith(`${previous.label}\n`), previous.id).toBe(false);
    }
    expect(decoded?.find((role) => role.id === "performance-specialist")?.label).toBe(
      "Performance Inspector",
    );

    for (const previous of replacedPreviousDefaults) {
      const customPrompt = `Custom ${previous.id} prompt that must stay untouched.`;
      expect(
        normalizeAgentRoles([{ ...previous, prompt: customPrompt }])[0]?.prompt,
        previous.id,
      ).toBe(customPrompt);
    }

    for (const [id, expectedPrefix] of [
      ["architect", "Team Architect (read-only)."],
      ["researcher", "Team Researcher (read-only)."],
      ["implementer", "Team Implementer."],
      ["test-engineer", "Team Test Engineer."],
    ] as const) {
      const role = SPECIALIST_AGENT_ROLES.find((candidate) => candidate.id === id);
      expect(role?.prompt?.startsWith(expectedPrefix), id).toBe(true);
    }
  });
});

describe("ServerSettings project overrides across versions", () => {
  it("keeps a stored project agent-team override as an unknown key that no longer applies", () => {
    const projectId = ProjectId.make("project-legacy-agent-team");
    const storedRoles = [{ id: "coder", label: "Coder", prompt: "legacy custom prompt" }];
    const storedAssignments = {
      coder: { instanceId: "inst", model: "model" },
    };
    const entry = decodeServerSettings({
      projectSettingsOverrides: {
        [projectId]: { agentRoles: storedRoles, agentRoleAssignments: storedAssignments },
      },
    }).projectSettingsOverrides[projectId] as Record<string, unknown> | undefined;

    // The keys round-trip untouched, but they are not project-scoped settings anymore.
    expect(entry?.agentRoles).toEqual(storedRoles);
    expect(entry?.agentRoleAssignments).toEqual(storedAssignments);
    expect(PROJECT_SCOPED_SERVER_SETTING_KEYS).not.toContain("agentRoles");
    expect(PROJECT_SCOPED_SERVER_SETTING_KEYS).not.toContain("agentRoleAssignments");
  });

  it("sends back an override key from a newer server when an older client edits the entry", () => {
    const projectId = ProjectId.make("project-a");
    // As an older client reads a newer server's settings, with one key it does not know.
    const entry = decodeServerSettings({
      projectSettingsOverrides: {
        [projectId]: { defaultAutoPull: true, addedByNewerServer: { mode: "kept" } },
      },
    }).projectSettingsOverrides[projectId];

    const sent = encodeServerSettingsPatch({
      projectSettingsOverrides: { [projectId]: { ...entry, defaultAutoPull: false } },
    });

    expect(decodeServerSettingsPatch(sent).projectSettingsOverrides?.[projectId]).toEqual({
      defaultAutoPull: false,
      addedByNewerServer: { mode: "kept" },
    });
  });
});

describe("resolveProjectProviderInstanceEnabled", () => {
  const projectId = "project-a" as ProjectId;
  const instanceId = ProviderInstanceId.make("codex_work");

  it("lets a project disable an instance the machine enabled", () => {
    const settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [instanceId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
      },
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
      },
    };
    expect(resolveProjectProviderInstanceEnabled(settings, projectId, instanceId)).toBe(false);
  });
});

describe("requiredScopesForProjectMutation", () => {
  it("adds the settings scope only when a mutation carries scripts", () => {
    const projectId = "project-1" as ProjectId;
    const commandId = "command-1" as CommandId;
    expect(
      requiredScopesForProjectMutation({ type: "project.update", commandId, projectId }),
    ).toEqual(["orchestration:operate"]);
    expect(
      requiredScopesForProjectMutation({
        type: "project.update",
        commandId,
        projectId,
        scripts: [],
      }),
    ).toEqual(["orchestration:operate", "settings:write"]);
  });
});

describe("voice settings", () => {
  it("does not import voice consent from ordinary device preferences", () => {
    const imported = {
      voiceTranscriptionEnvironmentId: "env-1",
      voiceTranscriptionDestination: { kind: "environment", environmentId: "env-1" },
      speechPostProcessingEnabled: true,
    };
    expect(decodeClientSettings({}).speechSilenceFiltering).toBe(true);
    expect(decodeClientSettings({}).speechStreaming).toBe(true);
    expect(decodeClientSettings({ speechStreaming: false }).speechStreaming).toBe(false);
    expect(decodeClientSettingsPatch({ speechStreaming: false })).toEqual({
      speechStreaming: false,
    });
    expect(decodeClientSettingsPatch({ speechSilenceFiltering: false })).toEqual({
      speechSilenceFiltering: false,
    });
    for (const key of Object.keys(imported)) {
      expect(decodeClientSettings(imported)).not.toHaveProperty(key);
      expect(decodeClientSettingsPatch(imported)).not.toHaveProperty(key);
    }
  });

  it("keeps the correction cue personal and project vocabulary on the environment", () => {
    expect(decodeClientSettings({}).speechCorrectionWord).toBe("");
    expect(() => decodeClientSettingsPatch({ speechCorrectionWord: "x".repeat(51) })).toThrow();
    expect(DEFAULT_SERVER_SETTINGS.speechProjectCustomWords).toEqual([]);
    expect(PROJECT_SCOPED_SERVER_SETTING_KEYS).toContain("speechProjectCustomWords");
  });
});

describe("server model preferences", () => {
  it("distinguishes unmigrated lists from deliberately cleared lists", () => {
    expect(decodeServerSettings({})).toMatchObject({
      favorites: null,
      providerModelPreferences: null,
    });
    const input = { favorites: [], providerModelPreferences: {} };
    expect(encodeServerSettings(decodeServerSettings(input))).toMatchObject(input);
    expect(decodeServerSettingsPatch(input)).toEqual(input);
  });
});

describe("native OpenAI API opt-in defaults", () => {
  it("keeps the openai driver disabled by default without changing codex", () => {
    const openaiDriver = ProviderDriverKind.make("openai");
    const codexDriver = ProviderDriverKind.make("codex");
    const openaiId = ProviderInstanceId.make("openai");
    const codexId = ProviderInstanceId.make("codex");

    expect(resolveProviderInstanceEnabled({ driver: openaiDriver })).toBe(false);
    expect(resolveProviderInstanceEnabled({ driver: openaiDriver, enabled: true })).toBe(true);
    expect(resolveProviderInstanceEnabled({ driver: codexDriver })).toBe(true);
    expect(resolveProjectProviderInstanceEnabled(DEFAULT_SERVER_SETTINGS, null, openaiId)).toBe(
      false,
    );
    expect(resolveProjectProviderInstanceEnabled(DEFAULT_SERVER_SETTINGS, null, codexId)).toBe(
      true,
    );
  });

  it("defaults global openaiApiBudget to a $0 cap with bounded limits and providers:manage guard", () => {
    expect(DEFAULT_SERVER_SETTINGS.openaiApiBudget).toEqual({
      monthlySpendLimitMicroUsd: 0,
      billingPeriodAnchorDay: 1,
      maxConcurrentRequests: 1,
      maxOutputTokens: 4_096,
    });

    const liveTestPatch = decodeServerSettingsPatch({
      openaiApiBudget: {
        monthlySpendLimitMicroUsd: 50_000,
        billingPeriodAnchorDay: 31,
        maxConcurrentRequests: 1,
        maxOutputTokens: 64,
      },
    });
    expect(liveTestPatch.openaiApiBudget).toEqual({
      monthlySpendLimitMicroUsd: 50_000,
      billingPeriodAnchorDay: 31,
      maxConcurrentRequests: 1,
      maxOutputTokens: 64,
    });
    expect(requiredScopesForServerSettingsPatch(liveTestPatch)).toEqual([AuthProvidersManageScope]);

    expect(() =>
      decodeServerSettingsPatch({ openaiApiBudget: { monthlySpendLimitMicroUsd: -1 } }),
    ).toThrow();
    expect(() =>
      decodeServerSettingsPatch({ openaiApiBudget: { monthlySpendLimitMicroUsd: 1.5 } }),
    ).toThrow();
    expect(() =>
      decodeServerSettingsPatch({ openaiApiBudget: { billingPeriodAnchorDay: 0 } }),
    ).toThrow();
    expect(() =>
      decodeServerSettingsPatch({ openaiApiBudget: { billingPeriodAnchorDay: 32 } }),
    ).toThrow();
    expect(() =>
      decodeServerSettingsPatch({ openaiApiBudget: { maxConcurrentRequests: 0 } }),
    ).toThrow();
    expect(() =>
      decodeServerSettingsPatch({ openaiApiBudget: { maxConcurrentRequests: 33 } }),
    ).toThrow();
    expect(() => decodeServerSettingsPatch({ openaiApiBudget: { maxOutputTokens: 15 } })).toThrow();
    expect(() =>
      decodeServerSettingsPatch({ openaiApiBudget: { maxOutputTokens: 128_001 } }),
    ).toThrow();
  });
});

describe("standalone Gemini API budget settings", () => {
  it("defaults global geminiApiBudget to a $0 cap with bounded limits and providers:manage guard", () => {
    expect(DEFAULT_SERVER_SETTINGS.geminiApiBudget).toEqual({
      monthlySpendLimitMicroUsd: 0,
      billingPeriodAnchorDay: 1,
      maxConcurrentRequests: 1,
      maxOutputTokens: 4_096,
    });

    const patch = decodeServerSettingsPatch({
      geminiApiBudget: {
        monthlySpendLimitMicroUsd: 250_000,
        billingPeriodAnchorDay: 31,
        maxConcurrentRequests: 4,
        maxOutputTokens: 2_048,
      },
    });
    expect(patch.geminiApiBudget).toEqual({
      monthlySpendLimitMicroUsd: 250_000,
      billingPeriodAnchorDay: 31,
      maxConcurrentRequests: 4,
      maxOutputTokens: 2_048,
    });
    expect(requiredScopesForServerSettingsPatch(patch)).toEqual([AuthProvidersManageScope]);

    // Decodes legacy server settings missing geminiApiBudget while preserving openaiApiBudget.
    const legacyDecoded = decodeServerSettings({
      openaiApiBudget: {
        monthlySpendLimitMicroUsd: 500_000,
        billingPeriodAnchorDay: 15,
        maxConcurrentRequests: 3,
        maxOutputTokens: 2_048,
      },
    });
    expect(legacyDecoded.openaiApiBudget).toEqual({
      monthlySpendLimitMicroUsd: 500_000,
      billingPeriodAnchorDay: 15,
      maxConcurrentRequests: 3,
      maxOutputTokens: 2_048,
    });
    expect(legacyDecoded.geminiApiBudget).toEqual(DEFAULT_SERVER_SETTINGS.geminiApiBudget);

    expect(() =>
      decodeServerSettingsPatch({ geminiApiBudget: { monthlySpendLimitMicroUsd: -1 } }),
    ).toThrow();
    expect(() =>
      decodeServerSettingsPatch({ geminiApiBudget: { monthlySpendLimitMicroUsd: 1.5 } }),
    ).toThrow();
    expect(() =>
      decodeServerSettingsPatch({
        geminiApiBudget: { monthlySpendLimitMicroUsd: 1_000_000_000_001 },
      }),
    ).toThrow();
    expect(() =>
      decodeServerSettingsPatch({ geminiApiBudget: { billingPeriodAnchorDay: 0 } }),
    ).toThrow();
    expect(() =>
      decodeServerSettingsPatch({ geminiApiBudget: { billingPeriodAnchorDay: 32 } }),
    ).toThrow();
    expect(() =>
      decodeServerSettingsPatch({ geminiApiBudget: { maxConcurrentRequests: 0 } }),
    ).toThrow();
    expect(() =>
      decodeServerSettingsPatch({ geminiApiBudget: { maxConcurrentRequests: 33 } }),
    ).toThrow();
    expect(() => decodeServerSettingsPatch({ geminiApiBudget: { maxOutputTokens: 15 } })).toThrow();
    expect(() =>
      decodeServerSettingsPatch({ geminiApiBudget: { maxOutputTokens: 128_001 } }),
    ).toThrow();
  });

  it("defaults GeminiSettings to disabled ADC mode with an empty project ID and supports API key mode without storing secrets", () => {
    const decodeGeminiSettings = Schema.decodeUnknownSync(GeminiSettings);
    expect(decodeGeminiSettings({})).toEqual({
      enabled: false,
      authMode: "adc",
      gcpProjectId: "",
    });
    expect(
      decodeGeminiSettings({
        enabled: true,
        gcpProjectId: "  my-gcp-project-42  ",
      }),
    ).toEqual({
      enabled: true,
      authMode: "adc",
      gcpProjectId: "my-gcp-project-42",
    });
    expect(
      decodeGeminiSettings({
        enabled: true,
        authMode: "api-key",
      }),
    ).toEqual({
      enabled: true,
      authMode: "api-key",
      gcpProjectId: "",
    });

    // Unknown secret fields must never persist in GeminiSettings.
    const withUnknownSecret = decodeGeminiSettings({
      enabled: true,
      authMode: "api-key",
      apiKey: "AIzaSyShouldNotPersist1234567890",
    });
    expect("apiKey" in withUnknownSecret).toBe(false);

    expect(() => decodeGeminiSettings({ authMode: "oauth" })).toThrow();
    expect(() => decodeGeminiSettings({ gcpProjectId: "My-Uppercase" })).toThrow();
    expect(() => decodeGeminiSettings({ gcpProjectId: "short" })).toThrow();
    expect(() => decodeGeminiSettings({ gcpProjectId: "trailing-dash-" })).toThrow();
    expect(() => decodeGeminiSettings({ gcpProjectId: "../traversal" })).toThrow();
    expect(() =>
      decodeGeminiSettings({ gcpProjectId: "https://generativelanguage.googleapis.com" }),
    ).toThrow();

    expect(
      resolveProviderInstanceEnabled({
        driver: ProviderDriverKind.make("gemini"),
      }),
    ).toBe(false);
    expect(
      resolveProviderInstanceEnabled({
        driver: ProviderDriverKind.make("gemini"),
        enabled: true,
      }),
    ).toBe(true);
  });
});
