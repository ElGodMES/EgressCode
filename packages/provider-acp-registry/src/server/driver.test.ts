import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AcpRegistryOperationError,
  EnvironmentId,
  ProviderInstanceId,
  ProviderSessionId,
  type ServerProvider,
  ThreadId,
  TrimmedNonEmptyString,
} from "@egresscode/contracts";
import * as IdAllocator from "@egresscode/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@egresscode/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@egresscode/provider-core/server/ProviderEventLoggers";
import * as TestProviderHost from "@egresscode/provider-testing/TestProviderHost";
import { toCustomModelSetting } from "@egresscode/shared/model";
import {
  createUsageLimitCircuitBreaker,
  DEVIN_RATE_LIMIT_WINDOW_ID,
} from "@egresscode/shared/usageLimits";
import { AcpRegistrySettings } from "../settings.ts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as AcpRegistryRuntimeCoordinator from "./AcpRegistryRuntimeCoordinator.ts";
import * as AcpRegistrySupport from "./AcpRegistrySupport.ts";
import {
  AcpRegistryDriver,
  applyAcpRegistryAvailableCommands,
  applyAcpRegistryLiveConfiguration,
  buildCheckedAcpRegistrySnapshot,
  checkAcpRegistryProviderReadiness,
  checkAcpRegistryProviderStatus,
  isAcpRegistryCacheValid,
  updateAcpRegistryEnrichmentCache,
} from "./driver.ts";
import {
  acpRegistryAdvertisesModelCatalog,
  acpRegistryProbeResult,
  normalizeAcpRegistryLiveConfiguration,
} from "./probe.ts";

const decodeSettings = Schema.decodeSync(AcpRegistrySettings);
const identity = {
  instanceId: ProviderInstanceId.make("acpRegistry_test"),
  displayName: "Test ACP",
  accentColor: undefined,
  continuationKey: "acpRegistry:instance:acpRegistry_test",
};
const noSessionManagement = {
  canList: false,
  canLoad: false,
  canResume: false,
  canLogout: false,
  canDelete: false,
  canConfigureProviders: false,
} as const;

function catalogWithInspection(
  inspection: AcpRegistrySupport.AcpRegistryInspection,
): AcpRegistrySupport.AcpRegistryCatalog["Service"] {
  return {
    search: () => Effect.die("unused search"),
    prepare: () => Effect.die("unused prepare"),
    inspect: () => Effect.succeed(inspection),
    resolve: () => Effect.die("unused resolve"),
    uninstallManagedBinary: () => Effect.die("unused uninstall"),
  };
}

function providerWithModels(
  models: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly description: string | null;
  }>,
  currentModelId: string | null,
): ReturnType<typeof buildCheckedAcpRegistrySnapshot> {
  return buildCheckedAcpRegistrySnapshot({
    ...identity,
    settings: decodeSettings({ agentId: "test-agent" }),
    checkedAt: "2026-08-13T10:00:00.000Z",
    inspection: {
      status: "ready",
      agentId: "test-agent",
      version: "1.0.0",
      distribution: "npx",
    },
    probe: {
      probe: {
        instanceId: identity.instanceId,
        ready: true,
        icon: null,
        authMethods: [],
        models,
        currentModelId,
        configOptions: [],
        sessionManagement: noSessionManagement,
      },
      slashCommands: [],
      skills: [],
    },
  });
}

describe("acpRegistrySnapshotReadiness", () => {
  it("keeps the custom model display name and options saved by the Settings editor", () => {
    const fastMode = { id: "fast", label: "Fast mode", type: "boolean" } as const;
    const snapshot = buildCheckedAcpRegistrySnapshot({
      ...identity,
      settings: decodeSettings({
        agentId: "test-agent",
        customModels: [
          toCustomModelSetting({
            slug: "gateway/my-model",
            name: "My model",
            capabilities: { optionDescriptors: [fastMode] },
          }),
        ],
      }),
      checkedAt: "2026-08-13T10:00:00.000Z",
      inspection: { status: "ready", agentId: "test-agent", version: "1.0.0", distribution: "npx" },
    });
    const model = snapshot.models.find((entry) => entry.slug === "gateway/my-model");
    expect(model?.name).toBe("My model");
    expect(model?.capabilities?.optionDescriptors).toEqual([fastMode]);
  });

  it("shows the version reported by a local ACP agent", () => {
    const probe = acpRegistryProbeResult(identity.instanceId, {
      sessionId: "test-session",
      initializeResult: {
        protocolVersion: 1,
        agentInfo: { name: "Example agent", version: "1.5.9" },
      },
      sessionSetupResult: {},
      modelConfigId: undefined,
    });
    const snapshot = buildCheckedAcpRegistrySnapshot({
      ...identity,
      settings: decodeSettings({ source: "local", commandPath: "example" }),
      checkedAt: "2026-08-13T10:00:00.000Z",
      inspection: { status: "ready", agentId: "example", version: null, distribution: "local" },
      probe: { probe, slashCommands: [], skills: [] },
    });
    expect(snapshot.version).toBe("1.5.9");
    const withoutVersion = acpRegistryProbeResult(identity.instanceId, {
      sessionId: "test-session",
      initializeResult: { protocolVersion: 1 },
      sessionSetupResult: {},
      modelConfigId: undefined,
    });
    expect(
      buildCheckedAcpRegistrySnapshot({
        ...identity,
        settings: decodeSettings({ source: "local", commandPath: "example" }),
        checkedAt: "2026-08-13T10:00:00.000Z",
        inspection: { status: "ready", agentId: "example", version: null, distribution: "local" },
        probe: { probe: withoutVersion, slashCommands: [], skills: [] },
      }).version,
    ).toBeNull();
  });

  it("treats a live empty command advertisement as an authoritative replacement", () => {
    const provider = buildCheckedAcpRegistrySnapshot({
      ...identity,
      settings: decodeSettings({ agentId: "test-agent" }),
      checkedAt: "2026-08-13T10:00:00.000Z",
      inspection: {
        status: "ready",
        agentId: "test-agent",
        version: "1.0.0",
        distribution: "npx",
        documentationUrl: "https://example.test/agent/setup",
      },
      probe: {
        probe: {
          instanceId: identity.instanceId,
          ready: true,
          icon: null,
          authMethods: [],
          models: [],
          currentModelId: null,
          configOptions: [],
          sessionManagement: noSessionManagement,
        },
        slashCommands: [{ name: "stale" }],
        skills: [{ name: "stale-skill", path: "stale", enabled: true }],
      },
    });

    const replaced = applyAcpRegistryAvailableCommands(
      provider,
      Option.some({ slashCommands: [], skills: [] }),
    );
    expect(replaced.slashCommands).toEqual([]);
    expect(replaced.skills).toEqual([]);
    expect(applyAcpRegistryAvailableCommands(provider, Option.none()).slashCommands).toEqual([
      { name: "stale" },
    ]);
    expect(provider.iconUrl).toBe(
      "https://cdn.agentclientprotocol.com/registry/v1/latest/test-agent.svg",
    );
    expect(provider.setup).toMatchObject({
      canAuthenticate: false,
      documentationUrl: "https://example.test/agent/setup",
    });
  });

  it("keeps authentication unknown when an agent permits a discovery session before sign-in", () => {
    const snapshot = buildCheckedAcpRegistrySnapshot({
      ...identity,
      settings: decodeSettings({ agentId: "test-agent" }),
      checkedAt: "2026-08-13T10:00:00.000Z",
      inspection: {
        status: "ready",
        agentId: "test-agent",
        version: "1.0.0",
        distribution: "binary",
      },
      probe: {
        probe: {
          instanceId: identity.instanceId,
          ready: true,
          icon: null,
          authMethods: [{ id: "browser", name: "Browser", description: null, type: "agent" }],
          models: [],
          currentModelId: null,
          configOptions: [],
          sessionManagement: noSessionManagement,
        },
        slashCommands: [],
        skills: [],
      },
    });
    expect(snapshot.auth.status).toBe("unknown");
    expect(snapshot.setup?.canAuthenticate).toBe(true);
    expect(
      applyAcpRegistryLiveConfiguration(
        snapshot,
        { models: [], currentModelId: null, configOptions: [], modelsFromModelSelect: false },
        [],
      ).auth.status,
    ).toBe("unknown");
  });

  it("overlays live configuration without dropping probe-owned session capabilities", () => {
    const provider = buildCheckedAcpRegistrySnapshot({
      ...identity,
      settings: decodeSettings({ agentId: "test-agent" }),
      checkedAt: "2026-08-13T10:00:00.000Z",
      inspection: {
        status: "ready",
        agentId: "test-agent",
        version: "1.0.0",
        distribution: "npx",
      },
      probe: {
        probe: {
          instanceId: identity.instanceId,
          ready: true,
          icon: null,
          authMethods: [],
          models: [{ id: "probe-model", name: "Probe model", description: null }],
          currentModelId: "probe-model",
          configOptions: [],
          sessionManagement: {
            canList: true,
            canLoad: true,
            canResume: true,
            canLogout: true,
            canDelete: true,
            canConfigureProviders: true,
          },
        },
        slashCommands: [],
        skills: [],
      },
    });

    expect(
      applyAcpRegistryLiveConfiguration(
        provider,
        {
          models: [{ id: "live-model", name: "Live model", description: null }],
          currentModelId: "live-model",
          configOptions: [],
          modelsFromModelSelect: false,
        },
        [],
      ),
    ).toMatchObject({
      auth: { status: "unknown", canLogout: true },
      nativeSessions: { canList: true, canLoad: true, canResume: true },
      models: [{ slug: "live-model", isDefault: true }],
    });

    expect(
      applyAcpRegistryLiveConfiguration(
        provider,
        { models: [], currentModelId: null, configOptions: [], modelsFromModelSelect: false },
        [],
      ).models,
    ).toEqual(provider.models);

    const liveOptions = [
      {
        id: "effort",
        label: "Effort",
        type: "select" as const,
        options: [{ id: "high", label: "High" }],
        currentValue: "high",
      },
    ];
    expect(
      applyAcpRegistryLiveConfiguration(
        provider,
        {
          models: [],
          currentModelId: null,
          configOptions: liveOptions,
          modelsFromModelSelect: false,
        },
        [],
      ).models,
    ).toMatchObject([
      {
        slug: "probe-model",
        isDefault: true,
        capabilities: { optionDescriptors: [{ id: "effort", currentValue: "high" }] },
      },
    ]);

    // Session configOptions describe the current model only.
    const sharedMode = {
      id: "mode",
      label: "Mode",
      type: "select" as const,
      options: [{ id: "ask", label: "Ask" }],
      currentValue: "ask",
    };
    const twoModelList = [
      { id: "glm", name: "GLM", description: null },
      { id: "opus", name: "Opus", description: null },
    ];
    const afterGlm = applyAcpRegistryLiveConfiguration(
      provider,
      {
        models: twoModelList,
        currentModelId: "glm",
        configOptions: [...liveOptions, sharedMode],
        modelOptionIds: ["effort"],
      },
      [],
    );
    const twoModels = afterGlm.models;
    expect(twoModels.find((model) => model.slug === "glm")).toMatchObject({
      capabilities: { optionDescriptors: [{ id: "effort" }, { id: "mode" }] },
    });
    expect(
      twoModels.find((model) => model.slug === "opus")?.capabilities?.optionDescriptors ?? [],
    ).toEqual([sharedMode]);
    // A later session on another model keeps the options learned for this one.
    const afterOpus = applyAcpRegistryLiveConfiguration(
      afterGlm,
      {
        models: twoModelList,
        currentModelId: "opus",
        configOptions: [{ ...liveOptions[0]!, id: "thinking" }, sharedMode],
        modelOptionIds: ["thinking"],
      },
      [],
    ).models;
    expect(afterOpus.find((model) => model.slug === "glm")).toMatchObject({
      capabilities: { optionDescriptors: [{ id: "mode" }, { id: "effort" }] },
    });
    expect(afterOpus.find((model) => model.slug === "opus")).toMatchObject({
      capabilities: { optionDescriptors: [{ id: "thinking" }, { id: "mode" }] },
    });

    // Other models take the levels they advertise in `_meta`.
    const effort = {
      id: "effort",
      name: "Effort",
      category: "thought_level",
      type: "select" as const,
      currentValue: "high",
      options: [{ value: "high", name: "High" }],
    };
    const advertised = applyAcpRegistryLiveConfiguration(
      provider,
      normalizeAcpRegistryLiveConfiguration([effort], undefined, {
        currentModelId: "opus",
        availableModels: [
          { modelId: "opus", name: "Opus" },
          {
            modelId: "haiku",
            name: "Haiku",
            _meta: { reasoningEfforts: [{ value: "low", label: "Low" }], reasoningEffort: "low" },
          },
          { modelId: "glm", name: "GLM", _meta: { supportsReasoningEffort: false } },
        ],
      }),
      [],
    ).models.map((model) => model.capabilities?.optionDescriptors ?? []);
    expect(advertised).toEqual([
      [{ ...liveOptions[0]!, role: "reasoning" }],
      [
        {
          ...liveOptions[0]!,
          role: "reasoning",
          options: [{ id: "low", label: "Low" }],
          currentValue: "low",
        },
      ],
      [],
    ]);
  });

  it("keeps each Mistral Vibe model's own thinking levels", () => {
    const provider = buildCheckedAcpRegistrySnapshot({
      ...identity,
      settings: decodeSettings({ agentId: "mistral-vibe" }),
      checkedAt: "2026-11-18T10:00:00.000Z",
      inspection: {
        status: "ready",
        agentId: "mistral-vibe",
        version: "3.1.1",
        distribution: "binary",
      },
      probe: {
        probe: {
          instanceId: identity.instanceId,
          ready: true,
          icon: null,
          authMethods: [],
          models: [],
          currentModelId: null,
          configOptions: [],
          sessionManagement: noSessionManagement,
        },
        slashCommands: [],
        skills: [],
      },
    });
    // Mistral Vibe 3.1.1 sends its levels under category "thinking", for the session's model only.
    const vibeSession = (model: string, levels: ReadonlyArray<string>) =>
      normalizeAcpRegistryLiveConfiguration([
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: model,
          options: ["mistral-large-4-0-3", "mistral-medium-3.5"].map((value) => ({
            value,
            name: value,
          })),
        },
        {
          id: "thinking",
          name: "Thinking",
          category: "thinking",
          type: "select",
          currentValue: "high",
          options: levels.map((value) => ({ value, name: value })),
        },
      ]);
    const thinking = (levels: ReadonlyArray<string>) => ({
      id: "thinking",
      label: "Thinking",
      type: "select",
      options: levels.map((id) => ({ id, label: id })),
      currentValue: "high",
      role: "reasoning",
    });
    const descriptors = (snapshot: typeof provider) =>
      snapshot.models.map((model) => [model.slug, model.capabilities?.optionDescriptors ?? []]);

    const onLarge = applyAcpRegistryLiveConfiguration(
      provider,
      vibeSession("mistral-large-4-0-3", ["low", "medium", "high"]),
      [],
    );
    expect(descriptors(onLarge)).toEqual([
      ["mistral-large-4-0-3", [thinking(["low", "medium", "high"])]],
      ["mistral-medium-3.5", []],
    ]);
    const onMedium = applyAcpRegistryLiveConfiguration(
      onLarge,
      vibeSession("mistral-medium-3.5", ["off", "high"]),
      [],
    );
    expect(descriptors(onMedium)).toEqual([
      ["mistral-large-4-0-3", [thinking(["low", "medium", "high"])]],
      ["mistral-medium-3.5", [thinking(["off", "high"])]],
    ]);
  });

  it("gives each Devin model the thinking levels it re-advertises on a model switch", () => {
    const provider = buildCheckedAcpRegistrySnapshot({
      ...identity,
      settings: decodeSettings({ agentId: "devin" }),
      checkedAt: "2026-08-13T10:00:00.000Z",
      inspection: {
        status: "ready",
        agentId: "devin",
        version: "1.0.0",
        distribution: "binary",
      },
      probe: {
        probe: {
          instanceId: identity.instanceId,
          ready: true,
          icon: null,
          authMethods: [],
          models: [],
          currentModelId: null,
          configOptions: [],
          sessionManagement: noSessionManagement,
        },
        slashCommands: [],
        skills: [],
      },
    });

    // Devin advertises one mode option mirroring `modes`, a model catalog, and a
    // thought_level option scoped to the current model. Switching the model
    // re-advertises that model's own levels; the probe harvests them per model.
    const devinModes = [
      { value: "accept-edits", name: "Code" },
      { value: "smart", name: "Smart" },
      { value: "ask", name: "Ask" },
      { value: "plan", name: "Plan" },
      { value: "bypass", name: "Bypass Permissions" },
    ];
    const devinModels = [
      { value: "swe-2-high", name: "SWE-2" },
      { value: "gpt-6-2-astra-medium", name: "GPT-6.2 Astra" },
      { value: "claude-opus-5-5-medium", name: "Claude Opus 5.5" },
      { value: "claude-fable-5-2-medium", name: "Claude Fable 5.2" },
      { value: "adaptive", name: "Adaptive" },
    ];
    const devinSessionOptions = [
      {
        id: "mode",
        name: "Session Mode",
        category: "mode",
        type: "select" as const,
        currentValue: "accept-edits",
        options: devinModes,
      },
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select" as const,
        currentValue: "swe-2-high",
        options: devinModels,
      },
      {
        id: "thought_level",
        name: "Thinking",
        category: "thought_level",
        type: "select" as const,
        currentValue: "high",
        options: ["medium", "high", "max"].map((value) => ({ value, name: value })),
      },
    ];
    const modeState = {
      currentModeId: "accept-edits",
      availableModes: devinModes.map(({ value: id, name }) => ({ id, name })),
    };
    const thinking = (levels: ReadonlyArray<string>, currentValue = "medium") => ({
      id: "thought_level",
      label: "Thinking",
      type: "select" as const,
      options: levels.map((id) => ({ id, label: id })),
      currentValue,
      role: "reasoning" as const,
    });
    const fiveLevels = thinking(["low", "medium", "high", "xhigh", "max"]);
    const harvested = new Map([
      ["swe-2-high", thinking(["medium", "high", "max"], "high")],
      ["gpt-6-2-astra-medium", fiveLevels],
      ["claude-opus-5-5-medium", fiveLevels],
      ["claude-fable-5-2-medium", fiveLevels],
      ["adaptive", null],
    ]);

    const config = normalizeAcpRegistryLiveConfiguration(
      devinSessionOptions,
      modeState,
      undefined,
      harvested,
    );
    const sessionMode = {
      id: "mode",
      label: "Session Mode",
      type: "select" as const,
      options: devinModes.map(({ value: id, name: label }) => ({ id, label })),
      currentValue: "accept-edits",
    };
    // The mode option covers every advertised mode, so no synthetic control is added.
    expect(config.configOptions).toEqual([
      sessionMode,
      thinking(["medium", "high", "max"], "high"),
    ]);

    const snapshot = applyAcpRegistryLiveConfiguration(provider, config, []);
    expect(
      snapshot.models.map((model) => [model.slug, model.capabilities?.optionDescriptors ?? []]),
    ).toEqual([
      ["swe-2-high", [sessionMode, thinking(["medium", "high", "max"], "high")]],
      ["gpt-6-2-astra-medium", [sessionMode, fiveLevels]],
      ["claude-opus-5-5-medium", [sessionMode, fiveLevels]],
      ["claude-fable-5-2-medium", [sessionMode, fiveLevels]],
      ["adaptive", [sessionMode]],
    ]);
  });

  it("projects discovery without claiming authentication when no login methods are advertised", () => {
    const snapshot = buildCheckedAcpRegistrySnapshot({
      ...identity,
      settings: decodeSettings({
        agentId: "test-agent",
        customModels: [" custom-model ", "gpt-discovered"],
      }),
      checkedAt: "2026-08-13T10:00:00.000Z",
      inspection: {
        status: "ready",
        agentId: "test-agent",
        version: "1.0.0",
        distribution: "npx",
      },
      probe: {
        probe: {
          instanceId: identity.instanceId,
          ready: true,
          icon: null,
          authMethods: [],
          models: [{ id: "gpt-discovered", name: "GPT Discovered", description: null }],
          currentModelId: "gpt-discovered",
          configOptions: [],
          sessionManagement: noSessionManagement,
        },
        slashCommands: [{ name: "plan", description: "Create a plan", input: { hint: "topic" } }],
        skills: [{ name: "workspace-skill", path: "acp://skill/workspace-skill", enabled: true }],
      },
    });

    expect(snapshot.auth).toEqual({ status: "unknown", canLogout: false });
    expect(snapshot.supportsTextGeneration).toBe(false);
    expect(
      snapshot.models.map(({ slug, name, isCustom, isDefault }) => ({
        slug,
        name,
        isCustom,
        isDefault,
      })),
    ).toEqual([
      {
        slug: "gpt-discovered",
        name: "GPT Discovered",
        isCustom: false,
        isDefault: true,
      },
      {
        slug: "custom-model",
        name: "custom-model",
        isCustom: true,
        isDefault: undefined,
      },
    ]);
    expect(snapshot.slashCommands).toEqual([
      { name: "plan", description: "Create a plan", input: { hint: "topic" } },
    ]);
    expect(snapshot.skills).toEqual([
      { name: "workspace-skill", path: "acp://skill/workspace-skill", enabled: true },
    ]);
  });

  it("keeps a default model only when the agent advertises none", () => {
    const snapshot = buildCheckedAcpRegistrySnapshot({
      ...identity,
      settings: decodeSettings({ agentId: "test-agent" }),
      checkedAt: "2026-08-13T10:00:00.000Z",
      inspection: {
        status: "ready",
        agentId: "test-agent",
        version: "1.0.0",
        distribution: "uvx",
      },
      probe: {
        probe: {
          instanceId: identity.instanceId,
          ready: true,
          icon: null,
          authMethods: [],
          models: [],
          currentModelId: null,
          configOptions: [],
          sessionManagement: noSessionManagement,
        },
        slashCommands: [],
        skills: [],
      },
    });

    expect(snapshot.models.map((model) => model.slug)).toEqual(["default"]);
    expect(snapshot.models[0]?.isDefault).toBe(true);
  });

  it.each(["registry", "local"] as const)(
    "reports failed authentication after successful %s inspection",
    (source) => {
      const snapshot = buildCheckedAcpRegistrySnapshot({
        ...identity,
        settings: decodeSettings({
          source,
          ...(source === "local" ? { commandPath: "test-agent" } : { agentId: "test-agent" }),
          authMethodId: "grok-login",
        }),
        checkedAt: "2026-08-13T10:00:00.000Z",
        inspection: {
          status: "ready",
          agentId: "test-agent",
          version: source === "local" ? null : "1.0.0",
          distribution: source === "local" ? "local" : "binary",
        },
        probeError: new AcpRegistryOperationError({
          reason: "authentication_failed",
          message: "Login required.",
          authMethods: [
            {
              id: "api-key",
              name: "API key",
              description: null,
              type: "env_var",
            },
            {
              id: "grok-login",
              name: "Log in with Grok",
              description: null,
              type: "agent",
            },
          ],
        }),
      });

      expect(snapshot).toMatchObject({
        installed: true,
        version: source === "local" ? null : "1.0.0",
        status: "warning",
        setup: { canAuthenticate: true },
        auth: {
          status: "unauthenticated",
          type: "agent",
          label: "Log in with Grok",
        },
        message: 'Sign in in provider settings using "Log in with Grok".',
      });
    },
  );

  it.effect("runs the disposable probe only after local inspection is ready", () =>
    Effect.gen(function* () {
      const settings = decodeSettings({ agentId: "test-agent" });
      const environment = { PATH: "/provider/bin" };
      let receivedEnvironment: NodeJS.ProcessEnv | undefined;
      const snapshot = yield* checkAcpRegistryProviderStatus(
        {
          ...identity,
          settings,
          cwd: "/workspace",
          environment,
        },
        (input) =>
          Effect.sync(() => {
            receivedEnvironment = input.environment;
            return {
              probe: {
                instanceId: identity.instanceId,
                ready: true as const,
                icon: null,
                authMethods: [],
                models: [{ id: "agent-model", name: "Agent Model", description: null }],
                currentModelId: "agent-model",
                configOptions: [],
                sessionManagement: noSessionManagement,
              },
              slashCommands: [{ name: "review" }],
              skills: [],
            };
          }),
      ).pipe(
        Effect.provideService(
          AcpRegistrySupport.AcpRegistryCatalog,
          catalogWithInspection({
            status: "ready",
            agentId: "test-agent",
            version: "1.0.0",
            distribution: "npx",
          }),
        ),
      );

      expect(receivedEnvironment).toEqual({ ...environment, MISE_OFFLINE: "1" });
      expect(snapshot).toMatchObject({
        auth: { status: "unknown" },
        models: [{ slug: "agent-model" }],
        slashCommands: [{ name: "review" }],
        skills: [],
      });
    }),
  );

  it.effect("publishes concrete local readiness before background ACP discovery", () =>
    Effect.gen(function* () {
      const snapshot = yield* checkAcpRegistryProviderReadiness({
        ...identity,
        settings: decodeSettings({ agentId: "test-agent" }),
        environment: { PATH: "/provider/bin" },
      }).pipe(
        Effect.provideService(
          AcpRegistrySupport.AcpRegistryCatalog,
          catalogWithInspection({
            status: "ready",
            agentId: "test-agent",
            version: "1.0.0",
            distribution: "npx",
          }),
        ),
      );

      expect(snapshot).toMatchObject({
        installed: true,
        status: "ready",
        version: "1.0.0",
        auth: { status: "unknown" },
        message: "Checking ACP authentication, models, and commands in the background...",
      });
    }),
  );

  it("keeps a richer probed catalog when a live session reports one provisional model", () => {
    const provider = providerWithModels(
      [
        { id: "auto", name: "Auto", description: null },
        { id: "qmodel", name: "Qwen", description: null },
        { id: "kmodel", name: "Kimi", description: null },
      ],
      "auto",
    );

    const fallbackSelected = applyAcpRegistryLiveConfiguration(
      provider,
      {
        models: [{ id: "smodel", name: "Default", description: null }],
        currentModelId: "smodel",
        configOptions: [],
        modelsFromModelSelect: false,
      },
      [],
    );
    expect(fallbackSelected.models.map((m) => m.slug)).toEqual(["auto", "qmodel", "kmodel"]);
    expect(fallbackSelected.models.find((m) => m.slug === "auto")?.isDefault).toBe(true);

    const liveSelected = applyAcpRegistryLiveConfiguration(
      provider,
      {
        models: [{ id: "auto", name: "Auto", description: null }],
        currentModelId: "qmodel",
        configOptions: [],
        modelsFromModelSelect: false,
      },
      [],
    );
    expect(liveSelected.models.map((m) => m.slug)).toEqual(["auto", "qmodel", "kmodel"]);
    expect(liveSelected.models.find((m) => m.slug === "qmodel")?.isDefault).toBe(true);
    expect(liveSelected.models.find((m) => m.slug === "auto")?.isDefault).not.toBe(true);
  });

  it("honors an explicit single-model select even when it is absent from the probe catalog", () => {
    const provider = providerWithModels(
      [
        { id: "auto", name: "Auto", description: null },
        { id: "qmodel", name: "Qwen", description: null },
        { id: "kmodel", name: "Kimi", description: null },
      ],
      "auto",
    );

    const entitled = applyAcpRegistryLiveConfiguration(
      provider,
      {
        models: [{ id: "gmodel", name: "GPT-Pro", description: null }],
        currentModelId: "gmodel",
        configOptions: [],
        modelsFromModelSelect: true,
      },
      [],
    );
    expect(entitled.models.map((m) => m.slug)).toEqual(["gmodel"]);
    expect(entitled.models.find((m) => m.slug === "gmodel")?.isDefault).toBe(true);

    const narrowed = applyAcpRegistryLiveConfiguration(
      provider,
      {
        models: [{ id: "qmodel", name: "Qwen", description: null }],
        currentModelId: "qmodel",
        configOptions: [],
        modelsFromModelSelect: true,
      },
      [],
    );
    expect(narrowed.models.map((m) => m.slug)).toEqual(["qmodel"]);
    expect(narrowed.models.find((m) => m.slug === "qmodel")?.isDefault).toBe(true);
  });
});

describe("acpRegistryEnrichmentCache", () => {
  it("reuses a local probe until expiry even when inspection has no version", () => {
    const entry = { provider: providerWithModels([], null), expiresAt: 1_000 };
    expect(isAcpRegistryCacheValid(entry, null, true, 999)).toBe(true);
    expect(isAcpRegistryCacheValid(entry, null, true, 1_000)).toBe(false);
    expect(isAcpRegistryCacheValid(entry, "2.0.0", false, 999)).toBe(false);
    expect(isAcpRegistryCacheValid(entry, "1.0.0", false, 999)).toBe(true);
  });
  const settledConfiguration = {
    models: [
      { id: "auto", name: "Auto", description: null },
      { id: "qmodel", name: "Qwen", description: null },
      { id: "kmodel", name: "Kimi", description: null },
    ],
    currentModelId: "auto",
    configOptions: [],
    modelsFromModelSelect: true,
  };

  it("does not renew the cache deadline when live configuration is replayed unchanged", () => {
    const provider = providerWithModels(settledConfiguration.models, "auto");
    const cache = { generation: 1, entry: { provider, expiresAt: 1_000 } };

    const replayed = updateAcpRegistryEnrichmentCache({
      cache,
      configuration: settledConfiguration,
      customModels: [],
      now: 2_000,
    });

    expect(replayed).toBe(cache);
    expect(replayed.entry?.expiresAt).toBe(1_000);
  });

  it("updates the cache and promotes the expiry when live configuration discovers a catalog", () => {
    const provider = providerWithModels(
      [{ id: "smodel", name: "Default", description: null }],
      "smodel",
    );
    const cache = { generation: 1, entry: { provider, expiresAt: 1_000 } };

    const updated = updateAcpRegistryEnrichmentCache({
      cache,
      configuration: settledConfiguration,
      customModels: [],
      now: 5_000,
    });

    expect(updated.entry?.provider.models.map((m) => m.slug)).toEqual(["auto", "qmodel", "kmodel"]);
    expect((updated.entry?.expiresAt ?? 0) - 5_000).toBe(15 * 60 * 1_000);
    expect(updated.generation).toBe(2);
  });

  it("advances the cache epoch when a live update arrives before any probe lands", () => {
    const cache = { generation: 4, entry: null };

    const updated = updateAcpRegistryEnrichmentCache({
      cache,
      configuration: settledConfiguration,
      customModels: [],
      now: 5_000,
    });

    expect(updated.generation).toBe(5);
    expect(updated.entry).toBeNull();
  });
});

describe("acpRegistryAdvertisesModelCatalog", () => {
  it("counts choices inside option groups and available model state", () => {
    expect(
      acpRegistryAdvertisesModelCatalog([
        {
          id: "model",
          name: "Model",
          type: "select" as const,
          category: "model" as const,
          currentValue: "auto",
          options: [
            {
              groupId: "qwen",
              name: "Qwen",
              options: [
                { value: "auto", name: "Auto" },
                { value: "qmodel", name: "Qwen3.8-Max" },
              ],
            },
          ],
        },
      ]),
    ).toBe(true);
    expect(
      acpRegistryAdvertisesModelCatalog([
        {
          id: "model",
          name: "Model",
          type: "select" as const,
          category: "model" as const,
          currentValue: "smodel",
          options: [{ value: "smodel", name: "Sonus" }],
        },
      ]),
    ).toBe(false);
    expect(acpRegistryAdvertisesModelCatalog(undefined)).toBe(false);
    expect(
      acpRegistryAdvertisesModelCatalog(undefined, {
        availableModels: [
          { modelId: "auto", name: "Auto", description: null },
          { modelId: "qmodel", name: "Qwen", description: null },
        ],
        currentModelId: "auto",
      }),
    ).toBe(true);
  });
});

const fakeAgentSource = `
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "initialize") {
    send({
      id,
      result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [], agentInfo: { name: "fake", version: "1.5.9" } },
    });
  } else if (method === "session/new") {
    const modelIds = JSON.parse(readFileSync(process.argv[2], "utf8"));
    send({
      id,
      result: {
        sessionId: "probe-session",
        models: {
          currentModelId: modelIds[0],
          availableModels: modelIds.map((modelId) => ({ modelId, name: modelId })),
        },
      },
    });
    send({
      method: "session/update",
      params: {
        sessionId: "probe-session",
        update: { sessionUpdate: "available_commands_update", availableCommands: [] },
      },
    });
  } else {
    send({ id, result: {} });
  }
});
`;

const driverLayer = TestProviderHost.layer({ runBackgroundWork: false }).pipe(
  Layer.provideMerge(AcpRegistryRuntimeCoordinator.layer),
  Layer.provideMerge(IdAllocator.layer),
  Layer.provideMerge(McpProviderSessions.layer),
  Layer.provideMerge(
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
  ),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

it.layer(driverLayer, { excludeTestServices: true })("AcpRegistryDriver", (it) => {
  it.effect("creates without inspecting the agent, which may fetch the registry", () =>
    Effect.gen(function* () {
      const instance = yield* AcpRegistryDriver.create({
        instanceId: identity.instanceId,
        displayName: identity.displayName,
        enabled: true,
        environment: [],
        config: decodeSettings({ agentId: "test-agent" }),
      }).pipe(
        Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, {
          ...catalogWithInspection({ status: "unconfigured" }),
          inspect: () => Effect.die("inspected during creation"),
        }),
      );
      expect(yield* instance.snapshot.getSnapshot).toMatchObject({
        installed: false,
        message: "Checking ACP Registry agent readiness...",
      });
    }),
  );

  it.effect("drops cached and session-reported models when its caches are invalidated", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "acp-driver-" });
      const agentPath = path.join(directory, "agent.mjs");
      const modelsPath = path.join(directory, "models.json");
      yield* fileSystem.writeFileString(agentPath, fakeAgentSource);
      yield* fileSystem.writeFileString(modelsPath, JSON.stringify(["old-model", "other-model"]));
      const coordinator = yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;

      const instance = yield* AcpRegistryDriver.create({
        instanceId: identity.instanceId,
        displayName: identity.displayName,
        enabled: true,
        environment: [],
        config: decodeSettings({ agentId: "test-agent" }),
      }).pipe(
        Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, {
          ...catalogWithInspection({
            status: "ready",
            agentId: "test-agent",
            version: "1.0.0",
            distribution: "npx",
          }),
          resolve: () =>
            Effect.succeed({
              distribution: "npx" as const,
              spawn: { command: process.execPath, args: [agentPath, modelsPath] },
            }),
        }),
      );
      const modelSlugs = instance.snapshot.streamChanges.pipe(
        Stream.map((snapshot) => snapshot.models.map((model) => model.slug)),
      );
      const waitForModels = (expected: ReadonlyArray<string>) =>
        modelSlugs.pipe(
          Stream.filter((slugs) => slugs.join() === expected.join()),
          Stream.runHead,
        );

      const probed = yield* waitForModels(["old-model", "other-model"]).pipe(
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* instance.snapshot.refresh;
      yield* Fiber.join(probed);
      yield* coordinator.publishLiveConfiguration(
        identity.instanceId,
        normalizeAcpRegistryLiveConfiguration([], undefined, {
          currentModelId: "old-model",
          availableModels: [
            { modelId: "old-model", name: "old-model" },
            { modelId: "session-model", name: "session-model" },
          ],
        }),
      );
      yield* fileSystem.writeFileString(modelsPath, JSON.stringify(["old-model", "new-model"]));

      const refreshed = yield* waitForModels(["old-model", "new-model"]).pipe(
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* instance.invalidateCaches ?? Effect.void;
      yield* instance.snapshot.refresh;
      expect(Option.isSome(yield* Fiber.join(refreshed))).toBe(true);
    }),
  );

  it.effect("keeps a local agent's reported version through the next readiness check", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "acp-driver-" });
      const agentPath = path.join(directory, "agent.mjs");
      const modelsPath = path.join(directory, "models.json");
      yield* fileSystem.writeFileString(agentPath, fakeAgentSource);
      yield* fileSystem.writeFileString(modelsPath, JSON.stringify(["model-a"]));

      const instance = yield* AcpRegistryDriver.create({
        instanceId: identity.instanceId,
        displayName: identity.displayName,
        enabled: true,
        environment: [],
        config: decodeSettings({ source: "local", commandPath: "agent" }),
      }).pipe(
        Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, {
          ...catalogWithInspection({
            status: "ready",
            agentId: "agent",
            version: null,
            distribution: "local",
          }),
          resolve: () =>
            Effect.succeed({
              distribution: "local" as const,
              spawn: { command: process.execPath, args: [agentPath, modelsPath] },
            }),
        }),
      );
      const probed = yield* instance.snapshot.streamChanges.pipe(
        Stream.filter((snapshot) => snapshot.version === "1.5.9"),
        Stream.runHead,
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* instance.snapshot.refresh;
      yield* Fiber.join(probed);

      const nextPublished = yield* instance.snapshot.streamChanges.pipe(
        Stream.runHead,
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* instance.invalidateCaches ?? Effect.void;
      yield* instance.snapshot.refresh;
      const next = yield* Fiber.join(nextPublished);
      expect(Option.map(next, (snapshot) => snapshot.version)).toEqual(Option.some("1.5.9"));
    }),
  );

  it.effect("keeps options learned for each model across a refresh", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "acp-driver-" });
      const agentPath = path.join(directory, "agent.mjs");
      const modelsPath = path.join(directory, "models.json");
      yield* fileSystem.writeFileString(agentPath, fakeAgentSource);
      yield* fileSystem.writeFileString(modelsPath, JSON.stringify(["model-a", "model-b"]));
      const coordinator = yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;

      const instance = yield* AcpRegistryDriver.create({
        instanceId: identity.instanceId,
        displayName: identity.displayName,
        enabled: true,
        environment: [],
        config: decodeSettings({ agentId: "test-agent" }),
      }).pipe(
        Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, {
          ...catalogWithInspection({
            status: "ready",
            agentId: "test-agent",
            version: "1.0.0",
            distribution: "npx",
          }),
          resolve: () =>
            Effect.succeed({
              distribution: "npx" as const,
              spawn: { command: process.execPath, args: [agentPath, modelsPath] },
            }),
        }),
      );
      const effortBySlug = (snapshot: ServerProvider) =>
        snapshot.models
          .map(
            (model) =>
              `${model.slug}:${(model.capabilities?.optionDescriptors ?? []).map((option) => option.id).join("+")}`,
          )
          .join();
      const waitFor = (expected: string) =>
        instance.snapshot.streamChanges.pipe(
          Stream.filter((snapshot) => effortBySlug(snapshot) === expected),
          Stream.runHead,
        );
      const session = (currentModelId: string) =>
        normalizeAcpRegistryLiveConfiguration(
          [
            {
              id: "effort",
              name: "Effort",
              category: "thought_level",
              type: "select",
              currentValue: "high",
              options: [
                { value: "low", name: "Low" },
                { value: "high", name: "High" },
              ],
            },
          ],
          undefined,
          {
            currentModelId,
            availableModels: [
              { modelId: "model-a", name: "model-a" },
              { modelId: "model-b", name: "model-b" },
            ],
          },
        );

      const probed = yield* waitFor("model-a:,model-b:").pipe(
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* instance.snapshot.refresh;
      yield* Fiber.join(probed);
      const learned = yield* waitFor("model-a:effort,model-b:effort").pipe(
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* coordinator.publishLiveConfiguration(identity.instanceId, session("model-b"));
      yield* coordinator.publishLiveConfiguration(identity.instanceId, session("model-a"));
      yield* Fiber.join(learned);

      yield* instance.snapshot.refresh;
      expect(effortBySlug(yield* instance.snapshot.getSnapshot)).toBe(
        "model-a:effort,model-b:effort",
      );
    }),
  );

  const fakeDevinMcpAgentSource = `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const [recordsPath, mode] = process.argv.slice(2);
const threadId = process.env.ECCODE_THREAD_ID ?? "unknown";
const authEnv = process.env.EC_ACP_MCP_AUTHORIZATION ?? null;
const record = (entry) =>
  appendFileSync(recordsPath, JSON.stringify({ threadId, authEnv, ...entry }) + "\\n");
const send = (message) =>
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "initialize") {
    if (mode === "v2-no-http") {
      send({
        id,
        result: {
          protocolVersion: 2,
          info: { name: "devin", version: "1.0.0" },
          capabilities: { session: {} },
          authMethods: [],
        },
      });
    } else if (mode === "v1-stdio-load-fail") {
      send({
        id,
        result: {
          protocolVersion: 1,
          agentCapabilities: { loadSession: true },
          authMethods: [],
          agentInfo: { name: "devin", version: "1.0.0" },
        },
      });
    } else {
      send({
        id,
        result: {
          protocolVersion: 1,
          agentCapabilities: { mcpCapabilities: { http: true } },
          authMethods: [],
          agentInfo: { name: "devin", version: "1.0.0" },
        },
      });
    }
  } else if (method === "session/load") {
    record({ method, sessionId: params?.sessionId ?? null, mcpServers: params?.mcpServers ?? [] });
    send({ id, error: { code: -32002, message: "Session not found" } });
  } else if (method === "session/new") {
    const sessionId = "devin-session-" + threadId;
    record({ method, sessionId, mcpServers: params?.mcpServers ?? [] });
    send({ id, result: { sessionId } });
  } else {
    send({ id, result: {} });
  }
});
`;

  const DevinSessionRecord = Schema.Struct({
    threadId: Schema.String,
    authEnv: Schema.NullOr(Schema.String),
    method: Schema.String,
    sessionId: Schema.NullOr(Schema.String),
    mcpServers: Schema.Array(Schema.Unknown),
  });
  const decodeDevinSessionRecord = Schema.decodeUnknownSync(
    Schema.fromJsonString(DevinSessionRecord),
  );

  const teamCapabilities: ReadonlySet<string> = new Set([
    "orchestration",
    "worktree",
    "pull-requests",
    "issues",
    "resolved-roster",
  ]);

  it.effect(
    "attaches the eccode HTTP MCP server to both root and concurrent subagent Devin session/new requests",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "acp-devin-http-" });
        const agentPath = path.join(directory, "devin-agent.mjs");
        const recordsPath = path.join(directory, "records.jsonl");
        yield* fileSystem.writeFileString(agentPath, fakeDevinMcpAgentSource);

        const devinInstanceId = ProviderInstanceId.make("acpRegistry_devin_http");
        const environmentId = EnvironmentId.make("env-devin-test");
        const endpoint = "http://127.0.0.1:43123/mcp";
        const rootThreadId = ThreadId.make("thread-devin-root");
        const rootProviderSessionId = ProviderSessionId.make("session-devin-root");
        const subagentThreadId = ThreadId.make("thread-devin-subagent");
        const subagentProviderSessionId = ProviderSessionId.make("session-devin-subagent");
        const modelSelection = {
          instanceId: devinInstanceId,
          model: TrimmedNonEmptyString.make("default"),
        };
        const runtimePolicy = {
          runtimeMode: "full-access" as const,
          interactionMode: "default" as const,
          cwd: directory,
        };

        yield* mcpSessions.set({
          environmentId,
          threadId: rootThreadId,
          providerSessionId: rootProviderSessionId,
          providerInstanceId: devinInstanceId,
          endpoint,
          authorizationHeader: "Bearer devin-root-team-token",
          browserToolsAvailable: false,
          capabilities: teamCapabilities,
        });
        yield* mcpSessions.set({
          environmentId,
          threadId: subagentThreadId,
          providerSessionId: subagentProviderSessionId,
          providerInstanceId: devinInstanceId,
          endpoint,
          authorizationHeader: "Bearer devin-subagent-team-token",
          browserToolsAvailable: false,
          capabilities: teamCapabilities,
          hasPendingWake: Effect.succeed(false),
        });

        const instance = yield* AcpRegistryDriver.create({
          instanceId: devinInstanceId,
          displayName: "Devin",
          enabled: true,
          environment: [],
          config: decodeSettings({ agentId: "devin" }),
        }).pipe(
          Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, {
            ...catalogWithInspection({
              status: "ready",
              agentId: "devin",
              version: "1.0.0",
              distribution: "npx",
            }),
            resolve: () =>
              Effect.succeed({
                distribution: "npx" as const,
                spawn: { command: process.execPath, args: [agentPath, recordsPath, "v1-http"] },
              }),
          }),
        );

        yield* Effect.scoped(
          Effect.gen(function* () {
            const rootRuntime = yield* instance.orchestrationAdapter.openSession({
              threadId: rootThreadId,
              providerSessionId: rootProviderSessionId,
              modelSelection,
              runtimePolicy,
            });
            const rootProviderThread = yield* rootRuntime.ensureThread({
              threadId: rootThreadId,
              modelSelection,
              runtimePolicy,
              providerSessionId: rootProviderSessionId,
            });
            expect(rootProviderThread.nativeThreadRef?.nativeId).toBe(
              "devin-session-thread-devin-root",
            );

            yield* Effect.scoped(
              Effect.gen(function* () {
                const subagentRuntime = yield* instance.orchestrationAdapter.openSession({
                  threadId: subagentThreadId,
                  providerSessionId: subagentProviderSessionId,
                  modelSelection,
                  runtimePolicy,
                });
                const subagentProviderThread = yield* subagentRuntime.ensureThread({
                  threadId: subagentThreadId,
                  modelSelection,
                  runtimePolicy,
                  providerSessionId: subagentProviderSessionId,
                });
                expect(subagentProviderThread.nativeThreadRef?.nativeId).toBe(
                  "devin-session-thread-devin-subagent",
                );
              }),
            );
          }),
        );

        const records = (yield* fileSystem.readFileString(recordsPath))
          .trim()
          .split("\n")
          .map((line) => decodeDevinSessionRecord(line));

        expect(records).toEqual([
          {
            threadId: "thread-devin-root",
            authEnv: "Bearer devin-root-team-token",
            method: "session/new",
            sessionId: "devin-session-thread-devin-root",
            mcpServers: [
              {
                type: "http",
                name: "eccode",
                url: endpoint,
                headers: [{ name: "Authorization", value: "Bearer devin-root-team-token" }],
              },
            ],
          },
          {
            threadId: "thread-devin-subagent",
            authEnv: "Bearer devin-subagent-team-token",
            method: "session/new",
            sessionId: "devin-session-thread-devin-subagent",
            mcpServers: [
              {
                type: "http",
                name: "eccode",
                url: endpoint,
                headers: [{ name: "Authorization", value: "Bearer devin-subagent-team-token" }],
              },
            ],
          },
        ]);
      }),
  );

  it.effect(
    "keeps the eccode stdio MCP bridge on Devin session/new fallbacks across ACP v1 load failure and ACP v2",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const directory = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "acp-devin-fallback-",
        });
        const agentPath = path.join(directory, "devin-agent.mjs");
        const v1RecordsPath = path.join(directory, "v1-records.jsonl");
        const v2RecordsPath = path.join(directory, "v2-records.jsonl");
        yield* fileSystem.writeFileString(agentPath, fakeDevinMcpAgentSource);

        const v1InstanceId = ProviderInstanceId.make("acpRegistry_devin_v1");
        const v2InstanceId = ProviderInstanceId.make("acpRegistry_devin_v2");
        const environmentId = EnvironmentId.make("env-devin-fallback");
        const endpoint = "http://127.0.0.1:43124/mcp";
        const rootThreadId = ThreadId.make("thread-devin-load-fallback");
        const rootProviderSessionId = ProviderSessionId.make("session-devin-load-fallback");
        const subagentThreadId = ThreadId.make("thread-devin-v2-subagent");
        const subagentProviderSessionId = ProviderSessionId.make("session-devin-v2-subagent");
        const v1ModelSelection = {
          instanceId: v1InstanceId,
          model: TrimmedNonEmptyString.make("default"),
        };
        const runtimePolicy = {
          runtimeMode: "full-access" as const,
          interactionMode: "default" as const,
          cwd: directory,
        };

        yield* mcpSessions.set({
          environmentId,
          threadId: rootThreadId,
          providerSessionId: rootProviderSessionId,
          providerInstanceId: v1InstanceId,
          endpoint,
          authorizationHeader: "Bearer devin-fallback-root-token",
          browserToolsAvailable: false,
          capabilities: teamCapabilities,
        });
        yield* mcpSessions.set({
          environmentId,
          threadId: subagentThreadId,
          providerSessionId: subagentProviderSessionId,
          providerInstanceId: v2InstanceId,
          endpoint,
          authorizationHeader: "Bearer devin-v2-subagent-token",
          browserToolsAvailable: false,
          capabilities: teamCapabilities,
          hasPendingWake: Effect.succeed(false),
        });

        const v1Instance = yield* AcpRegistryDriver.create({
          instanceId: v1InstanceId,
          displayName: "Devin",
          enabled: true,
          environment: [],
          config: decodeSettings({ agentId: "devin" }),
        }).pipe(
          Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, {
            ...catalogWithInspection({
              status: "ready",
              agentId: "devin",
              version: "1.0.0",
              distribution: "npx",
            }),
            resolve: () =>
              Effect.succeed({
                distribution: "npx" as const,
                spawn: {
                  command: process.execPath,
                  args: [agentPath, v1RecordsPath, "v1-stdio-load-fail"],
                },
              }),
          }),
        );

        yield* Effect.scoped(
          Effect.gen(function* () {
            const rootRuntime = yield* v1Instance.orchestrationAdapter.openSession({
              threadId: rootThreadId,
              providerSessionId: rootProviderSessionId,
              modelSelection: v1ModelSelection,
              runtimePolicy,
              initialNativeThreadId: "stale-native-session",
            });
            const rootProviderThread = yield* rootRuntime.ensureThread({
              threadId: rootThreadId,
              modelSelection: v1ModelSelection,
              runtimePolicy,
              providerSessionId: rootProviderSessionId,
            });
            expect(rootProviderThread.nativeThreadRef?.nativeId).toBe(
              "devin-session-thread-devin-load-fallback",
            );
          }),
        );

        const v2Instance = yield* AcpRegistryDriver.create({
          instanceId: v2InstanceId,
          displayName: "Devin V2",
          enabled: true,
          environment: [],
          config: decodeSettings({ agentId: "devin" }),
        }).pipe(
          Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, {
            ...catalogWithInspection({
              status: "ready",
              agentId: "devin",
              version: "2.0.0",
              distribution: "npx",
            }),
            resolve: () =>
              Effect.succeed({
                distribution: "npx" as const,
                spawn: {
                  command: process.execPath,
                  args: [agentPath, v2RecordsPath, "v2-no-http"],
                },
              }),
          }),
        );

        yield* Effect.scoped(
          Effect.gen(function* () {
            const v2ModelSelection = {
              instanceId: v2InstanceId,
              model: TrimmedNonEmptyString.make("default"),
            };
            const subagentRuntime = yield* v2Instance.orchestrationAdapter.openSession({
              threadId: subagentThreadId,
              providerSessionId: subagentProviderSessionId,
              modelSelection: v2ModelSelection,
              runtimePolicy,
            });
            const subagentProviderThread = yield* subagentRuntime.ensureThread({
              threadId: subagentThreadId,
              modelSelection: v2ModelSelection,
              runtimePolicy,
              providerSessionId: subagentProviderSessionId,
            });
            expect(subagentProviderThread.nativeThreadRef?.nativeId).toBe(
              "devin-session-thread-devin-v2-subagent",
            );
          }),
        );

        const v1Records = (yield* fileSystem.readFileString(v1RecordsPath))
          .trim()
          .split("\n")
          .map((line) => decodeDevinSessionRecord(line));
        expect(v1Records.map((entry) => [entry.method, entry.sessionId, entry.threadId])).toEqual([
          ["session/load", "stale-native-session", "thread-devin-load-fallback"],
          ["session/new", "devin-session-thread-devin-load-fallback", "thread-devin-load-fallback"],
        ]);
        const v1NewServer = v1Records[1]?.mcpServers[0];
        expect(v1NewServer).toMatchObject({
          name: "eccode",
          args: expect.arrayContaining(["acp-mcp-bridge"]),
          env: expect.arrayContaining([
            { name: "ELECTRON_RUN_AS_NODE", value: "1" },
            { name: "EC_ACP_MCP_ENDPOINT", value: endpoint },
            { name: "EC_ACP_MCP_AUTHORIZATION", value: "Bearer devin-fallback-root-token" },
          ]),
        });
        expect(v1NewServer).not.toHaveProperty("type");

        const v2Records = (yield* fileSystem.readFileString(v2RecordsPath))
          .trim()
          .split("\n")
          .map((line) => decodeDevinSessionRecord(line));
        expect(v2Records).toHaveLength(1);
        expect(v2Records[0]).toMatchObject({
          threadId: "thread-devin-v2-subagent",
          authEnv: "Bearer devin-v2-subagent-token",
          method: "session/new",
          sessionId: "devin-session-thread-devin-v2-subagent",
          mcpServers: [
            {
              type: "stdio",
              name: "eccode",
              args: expect.arrayContaining(["acp-mcp-bridge"]),
              env: expect.arrayContaining([
                { name: "ELECTRON_RUN_AS_NODE", value: "1" },
                { name: "EC_ACP_MCP_ENDPOINT", value: endpoint },
                { name: "EC_ACP_MCP_AUTHORIZATION", value: "Bearer devin-v2-subagent-token" },
              ]),
            },
          ],
        });
      }),
  );
});

describe("normalizeDevinToolCall", () => {
  it("promotes cognition.ai/inferenceToolName across generic titles while preserving custom titles", async () => {
    const { normalizeDevinToolCall } = await import("./devinAcp.ts");
    const baseTool = {
      toolCallId: "devin-mcp-1",
      kind: "other",
      status: "inProgress",
      title: "Running Tool",
      locations: [],
      data: {
        title: "Running Tool",
        meta: { "cognition.ai/inferenceToolName": "mcp__eccode__ec_ws_search" },
      },
    } as const;

    for (const title of ["", "Tool", "Running Tool", "mcp__eccode__ec_ws_search"]) {
      const normalized = normalizeDevinToolCall({
        ...baseTool,
        title,
        data: { ...baseTool.data, title },
      });
      expect(normalized.title).toBe("mcp__eccode__ec_ws_search");
      expect(normalized.data.title).toBe("mcp__eccode__ec_ws_search");
    }

    const custom = {
      ...baseTool,
      title: "Inspect workspace",
      data: { ...baseTool.data, title: "Inspect workspace" },
    };
    expect(normalizeDevinToolCall(custom)).toBe(custom);
  });
});

describe("AcpRegistryDriver Devin usage limits", () => {
  it.effect(
    "populates Devin usageLimits with active and rate-limited windows and reverts on resetAt expiry",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const startMs = Date.parse("2026-11-22T03:09:00.000Z");
          const resetAt = "2026-11-22T03:16:00.000Z";
          yield* TestClock.setTime(startMs);
          const coordinator = yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;
          const devinId = ProviderInstanceId.make("acpRegistry_devin");
          const otherId = ProviderInstanceId.make("acpRegistry_other");

          const readyCatalog = (agentId: string) => ({
            ...catalogWithInspection({
              status: "ready",
              agentId,
              version: "1.0.0",
              distribution: "binary",
            }),
            resolve: () =>
              Effect.fail(
                new AcpRegistrySupport.AcpRegistryError({
                  reason: "probe_failed",
                  detail: "probe skipped in test",
                }),
              ),
          });

          const devin = yield* AcpRegistryDriver.create({
            instanceId: devinId,
            displayName: "Devin",
            enabled: true,
            environment: [],
            config: decodeSettings({ agentId: "devin" }),
          }).pipe(
            Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, readyCatalog("devin")),
          );

          const other = yield* AcpRegistryDriver.create({
            instanceId: otherId,
            displayName: "Other",
            enabled: true,
            environment: [],
            config: decodeSettings({ agentId: "other-agent" }),
          }).pipe(
            Effect.provideService(
              AcpRegistrySupport.AcpRegistryCatalog,
              readyCatalog("other-agent"),
            ),
          );

          const readyDevin = yield* devin.snapshot.refresh;
          const readyOther = yield* other.snapshot.refresh;
          expect(readyOther.usageLimits).toBeUndefined();
          expect(readyDevin.usageLimits?.windows).toEqual([
            {
              id: DEVIN_RATE_LIMIT_WINDOW_ID,
              kind: "session",
              label: "Rate limit",
              usedPercent: 0,
            },
          ]);

          const waitForPercent = (expectedPercent: number) =>
            devin.snapshot.streamChanges.pipe(
              Stream.filter(
                (snapshot) => snapshot.usageLimits?.windows[0]?.usedPercent === expectedPercent,
              ),
              Stream.runHead,
            );

          // Live update from an attached server-side breaker (e.g. UsageLimitRecoveryWorker).
          const externalBreaker = createUsageLimitCircuitBreaker();
          yield* coordinator.attachUsageLimitBreaker(externalBreaker);

          const limitedFiber = yield* waitForPercent(100).pipe(
            Effect.forkScoped({ startImmediately: true }),
          );
          externalBreaker.recordFailure({
            instanceId: devinId,
            model: "swe-2-high",
            resetAt,
            nowMs: startMs,
          });
          const limitedSnapshot = Option.getOrThrow(yield* Fiber.join(limitedFiber));
          expect(limitedSnapshot.usageLimits?.windows).toEqual([
            {
              id: DEVIN_RATE_LIMIT_WINDOW_ID,
              kind: "session",
              label: "Rate limit",
              usedPercent: 100,
              resetsAt: resetAt,
              modelIds: ["swe-2-high"],
            },
          ]);

          // Advancing TestClock past resetAt clears the failure and reverts the snapshot to active.
          const recoveredFiber = yield* waitForPercent(0).pipe(
            Effect.forkScoped({ startImmediately: true }),
          );
          yield* TestClock.adjust("7 minutes");
          const recoveredSnapshot = Option.getOrThrow(yield* Fiber.join(recoveredFiber));
          expect(recoveredSnapshot.usageLimits?.windows).toEqual([
            {
              id: DEVIN_RATE_LIMIT_WINDOW_ID,
              kind: "session",
              label: "Rate limit",
              usedPercent: 0,
            },
          ]);
        }),
      ).pipe(Effect.provide(driverLayer)),
  );
});
