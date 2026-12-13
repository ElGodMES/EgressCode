import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodePath from "@effect/platform-node/NodePath";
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
import * as AcpSessionRuntime from "@egresscode/provider-acp/server/AcpSessionRuntime";
import * as IdAllocator from "@egresscode/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@egresscode/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@egresscode/provider-core/server/ProviderEventLoggers";
import * as TestProviderHost from "@egresscode/provider-testing/TestProviderHost";
import * as HostProcess from "@egresscode/shared/HostProcess";
import { toCustomModelSetting } from "@egresscode/shared/model";
import {
  createUsageLimitCircuitBreaker,
  DEVIN_RATE_LIMIT_WINDOW_ID,
} from "@egresscode/shared/usageLimits";
import { AcpRegistrySettings } from "../settings.ts";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as AcpRegistryRuntimeCoordinator from "./AcpRegistryRuntimeCoordinator.ts";
import * as AcpRegistrySupport from "./AcpRegistrySupport.ts";
import * as AcpRegistryAuth from "./auth.ts";
import {
  DEVIN_DAILY_QUOTA_WINDOW_ID,
  DEVIN_PLAN_USAGE_URL,
  DEVIN_WEEKLY_QUOTA_WINDOW_ID,
} from "./devinPlanUsage.ts";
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
import * as AcpRegistryProbe from "./probe.ts";

const {
  acpRegistryAdvertisesModelCatalog,
  acpRegistryProbeResult,
  normalizeAcpRegistryLiveConfiguration,
} = AcpRegistryProbe;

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

const strictNoNetworkHttpClientLayer = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    Effect.die(new Error(`Unexpected HTTP request in driver.test.ts: ${request.url}`)),
  ),
);

const isolatedDevinHostEnvLayer = Layer.effectContext(
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const isolatedHome = yield* fileSystem
      .makeTempDirectoryScoped({ prefix: "acp-driver-home-" })
      .pipe(Effect.orDie);
    const sanitizedEnv: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(process.env)) {
      const upper = key.toUpperCase();
      if (
        upper === "WINDSURF_API_KEY" ||
        upper === "CODEIUM_API_SERVER_URL" ||
        upper === "CODEIUM_SERVER_URL" ||
        upper === "WINDSURF_API_SERVER_URL" ||
        upper === "WINDSURF_SERVER_URL"
      ) {
        continue;
      }
      sanitizedEnv[key] = value;
    }
    sanitizedEnv.HOME = isolatedHome;
    sanitizedEnv.USERPROFILE = isolatedHome;
    sanitizedEnv.APPDATA = isolatedHome;
    sanitizedEnv.XDG_DATA_HOME = isolatedHome;
    return Layer.build(
      Layer.mergeAll(
        Layer.succeed(HostProcess.Environment, sanitizedEnv),
        Layer.succeed(HostProcess.HomeDirectory, isolatedHome),
      ),
    );
  }).pipe(Effect.flatten),
);

const driverLayer = TestProviderHost.layer({ runBackgroundWork: false }).pipe(
  Layer.provideMerge(AcpRegistryRuntimeCoordinator.layer),
  Layer.provideMerge(IdAllocator.layer),
  Layer.provideMerge(McpProviderSessions.layer),
  Layer.provideMerge(strictNoNetworkHttpClientLayer),
  Layer.provideMerge(isolatedDevinHostEnvLayer),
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

const DEVIN_SYNTHETIC_HOME = "/synthetic-home";
const DEVIN_SYNTHETIC_CREDENTIALS = `${DEVIN_SYNTHETIC_HOME}/.local/share/devin/credentials.toml`;
const DEVIN_DAILY_RESET_UNIX = 1_795_392_000; // 2026-11-23T00:00:00.000Z
const DEVIN_WEEKLY_RESET_UNIX = 1_795_910_400; // 2026-11-29T00:00:00.000Z

function makeSyntheticFileStat(sizeBytes: number): FileSystem.File.Info {
  return {
    type: "File",
    mtime: Option.none(),
    atime: Option.none(),
    birthtime: Option.none(),
    dev: 0n,
    ino: Option.none(),
    mode: 0o600,
    nlink: Option.none(),
    uid: Option.none(),
    gid: Option.none(),
    rdev: Option.none(),
    size: BigInt(sizeBytes) as FileSystem.File.Info["size"],
    blksize: Option.none(),
    blocks: Option.none(),
  };
}

function makeSyntheticFs(
  files: Map<string, string>,
  options?: {
    readonly onAfterPersist?: (filePath: string, data: string) => Effect.Effect<void>;
  },
) {
  let tempCounter = 0;
  const textDecoder = new TextDecoder();
  const notFound = (method: string, filePath: string) =>
    Effect.fail(
      PlatformError.systemError({
        _tag: "NotFound",
        module: "FileSystem",
        method,
        pathOrDescriptor: filePath,
      }),
    );
  return FileSystem.makeNoop({
    stat: (filePath) => {
      const content = files.get(filePath);
      return content === undefined
        ? notFound("stat", filePath)
        : Effect.succeed(makeSyntheticFileStat(Buffer.byteLength(content, "utf8")));
    },
    readFileString: (filePath) => {
      const content = files.get(filePath);
      return content === undefined ? notFound("readFileString", filePath) : Effect.succeed(content);
    },
    writeFileString: (filePath, data) =>
      Effect.sync(() => {
        files.set(filePath, data);
      }),
    exists: (filePath) => Effect.sync(() => files.has(filePath)),
    remove: (filePath) =>
      Effect.sync(() => {
        files.delete(filePath);
      }),
    readLink: (filePath) => notFound("readLink", filePath),
    makeDirectory: () => Effect.void,
    makeTempDirectory: (opts) =>
      Effect.sync(
        () => `${opts?.directory ?? "/synthetic-tmp"}/${opts?.prefix ?? "tmp"}${++tempCounter}`,
      ),
    makeTempDirectoryScoped: (opts) =>
      Effect.sync(
        () => `${opts?.directory ?? "/synthetic-tmp"}/${opts?.prefix ?? "tmp"}${++tempCounter}`,
      ),
    open: (filePath, opts) => {
      if (opts?.flag === "w" || opts?.flag === "r") {
        let chunks = "";
        return Effect.succeed({
          [FileSystem.FileTypeId]: FileSystem.FileTypeId,
          stat: Effect.succeed(makeSyntheticFileStat(0)),
          seek: () => Effect.succeed(0n),
          sync: Effect.void,
          read: () => Effect.succeed(0),
          readAlloc: () => Effect.succeedNone,
          truncate: () => Effect.void,
          write: (buffer) =>
            Effect.sync(() => {
              chunks += textDecoder.decode(buffer);
              files.set(filePath, chunks);
              return buffer.byteLength;
            }),
          writeAll: (buffer) =>
            Effect.sync(() => {
              chunks += textDecoder.decode(buffer);
              files.set(filePath, chunks);
            }),
        } satisfies FileSystem.File);
      }
      return notFound("open", filePath);
    },
    rename: (oldPath, newPath) =>
      Effect.gen(function* () {
        const value = files.get(oldPath);
        files.delete(oldPath);
        if (value !== undefined) {
          files.set(newPath, value);
          if (options?.onAfterPersist) {
            yield* options.onAfterPersist(newPath, value);
          }
        }
      }),
    chmod: () => Effect.void,
  });
}

function devinCredentialsToml(apiKey: string): string {
  return [
    `windsurf_api_key = "${apiKey}"`,
    'api_server_url = "https://server.codeium.com/"',
    'devin_webapp_host = "https://app.devin.ai/"',
    'devin_api_url = "https://api.devin.ai/"',
    "",
  ].join("\n");
}

function devinQuotaBody(input: {
  readonly dailyRemaining: number;
  readonly weeklyRemaining: number;
}): string {
  return JSON.stringify({
    userStatus: {
      planStatus: {
        dailyQuotaRemainingPercent: input.dailyRemaining,
        dailyQuotaResetAtUnix: DEVIN_DAILY_RESET_UNIX,
        weeklyQuotaRemainingPercent: input.weeklyRemaining,
        weeklyQuotaResetAtUnix: DEVIN_WEEKLY_RESET_UNIX,
      },
    },
  });
}

function jsonHttpResponse(
  request: Parameters<Parameters<typeof HttpClient.make>[0]>[0],
  status: number,
  body: string,
): HttpClientResponse.HttpClientResponse {
  return HttpClientResponse.fromWeb(
    request,
    new Response(body, {
      status,
      headers: { "content-type": "application/json" },
    }),
  );
}

function readyNoProbeCatalog(
  inspection: AcpRegistrySupport.AcpRegistryInspection,
): AcpRegistrySupport.AcpRegistryCatalog["Service"] {
  return {
    ...catalogWithInspection(inspection),
    resolve: () =>
      Effect.fail(
        new AcpRegistrySupport.AcpRegistryError({
          reason: "probe_failed",
          detail: "probe skipped in test",
        }),
      ),
  };
}

function makeDevinQuotaLayer(options: {
  readonly files: Map<string, string>;
  readonly httpHandler: (
    request: Parameters<Parameters<typeof HttpClient.make>[0]>[0],
  ) => Effect.Effect<HttpClientResponse.HttpClientResponse, HttpClientError.HttpClientError>;
  readonly runBackgroundWork?: boolean;
  readonly onAfterPersist?: (filePath: string, data: string) => Effect.Effect<void>;
}) {
  const syntheticFsLayer = Layer.succeed(
    FileSystem.FileSystem,
    makeSyntheticFs(
      options.files,
      options.onAfterPersist ? { onAfterPersist: options.onAfterPersist } : undefined,
    ),
  );
  const syntheticEnvLayer = Layer.mergeAll(
    syntheticFsLayer,
    NodePath.layerPosix,
    NodeCrypto.layer,
    Layer.succeed(HostProcess.Platform, "linux"),
    Layer.succeed(HostProcess.HomeDirectory, DEVIN_SYNTHETIC_HOME),
    Layer.succeed(HostProcess.Environment, { HOME: DEVIN_SYNTHETIC_HOME }),
    Layer.succeed(HttpClient.HttpClient, HttpClient.make(options.httpHandler)),
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
    Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make(() =>
        Effect.die(new Error("Unexpected child process spawn in Devin quota test")),
      ),
    ),
  );
  return TestProviderHost.layer({
    cwd: "/synthetic-cwd",
    runBackgroundWork: options.runBackgroundWork ?? false,
  }).pipe(
    Layer.provideMerge(AcpRegistryRuntimeCoordinator.layer),
    Layer.provideMerge(IdAllocator.layer),
    Layer.provideMerge(McpProviderSessions.layer),
    Layer.provideMerge(syntheticEnvLayer),
  );
}

describe("AcpRegistryDriver Devin usage limits", () => {
  it.effect(
    "probes once per eligible registry and local Devin check, permits unknown auth, and skips placeholder/getSnapshot/refreshUsage/non-Devin",
    () => {
      const files = new Map([[DEVIN_SYNTHETIC_CREDENTIALS, devinCredentialsToml("sk-ws-acct-a")]]);
      const requests: Array<{ readonly url: string; readonly body: string }> = [];
      const layer = makeDevinQuotaLayer({
        files,
        httpHandler: (request) =>
          Effect.sync(() => {
            const body =
              request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
            requests.push({ url: request.url, body });
            return jsonHttpResponse(
              request,
              200,
              devinQuotaBody({ dailyRemaining: 75, weeklyRemaining: 40 }),
            );
          }),
      });

      return Effect.scoped(
        Effect.gen(function* () {
          const startMs = Date.parse("2026-11-22T03:09:00.000Z");
          yield* TestClock.setTime(startMs);
          const registryId = ProviderInstanceId.make("acpRegistry_devin");
          const localId = ProviderInstanceId.make("acpRegistry_local_devin");
          const otherId = ProviderInstanceId.make("acpRegistry_other");

          const devinRegistry = yield* AcpRegistryDriver.create({
            instanceId: registryId,
            displayName: "Devin",
            enabled: true,
            environment: [],
            config: decodeSettings({ agentId: "devin" }),
          }).pipe(
            Effect.provideService(
              AcpRegistrySupport.AcpRegistryCatalog,
              readyNoProbeCatalog({
                status: "ready",
                agentId: "devin",
                version: "1.2.3",
                distribution: "binary",
              }),
            ),
          );

          // Placeholder creation must not trigger a quota probe.
          const placeholder = yield* devinRegistry.snapshot.getSnapshot;
          expect(placeholder.installed).toBe(false);
          expect(placeholder.usageLimits).toBeUndefined();
          expect(requests).toHaveLength(0);

          const initialRegistryFiber = yield* devinRegistry.snapshot.streamChanges.pipe(
            Stream.filter((s) => s.installed && s.usageLimits !== undefined),
            Stream.runHead,
            Effect.forkScoped({ startImmediately: true }),
          );
          const initialRegistry = Option.getOrThrow(yield* Fiber.join(initialRegistryFiber));
          expect(requests).toHaveLength(1);
          expect(requests[0]?.url).toBe(DEVIN_PLAN_USAGE_URL);
          expect(initialRegistry.auth.status).toBe("unknown");
          expect(initialRegistry.usageLimits?.credentialFingerprint).toBeTypeOf("string");
          expect(initialRegistry.usageLimits?.windows).toEqual([
            {
              id: DEVIN_DAILY_QUOTA_WINDOW_ID,
              kind: "session",
              label: "Daily",
              usedPercent: 25,
              resetsAt: "2026-11-23T00:00:00.000Z",
              windowDurationMins: 1440,
            },
            {
              id: DEVIN_WEEKLY_QUOTA_WINDOW_ID,
              kind: "weekly",
              label: "Weekly",
              usedPercent: 60,
              resetsAt: "2026-11-29T00:00:00.000Z",
              windowDurationMins: 10_080,
            },
          ]);

          // Reading snapshot, receiving live runtime updates, or invoking refreshUsage makes 0 extra HTTP requests.
          const coordinator = yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;
          yield* coordinator.publishAvailableCommands(registryId, {
            slashCommands: [{ name: "status" }],
            skills: [],
          });
          expect((yield* devinRegistry.snapshot.getSnapshot).usageLimits).toEqual(
            initialRegistry.usageLimits,
          );
          yield* devinRegistry.snapshot.refreshUsage ?? Effect.void;
          expect(requests).toHaveLength(1);

          // Local Devin binary with instance-scoped WINDSURF_API_KEY uses the instance env and probes once.
          const devinLocal = yield* AcpRegistryDriver.create({
            instanceId: localId,
            displayName: "Local Devin",
            enabled: true,
            environment: [
              { name: "WINDSURF_API_KEY", value: "sk-ws-local-override", sensitive: true },
            ],
            config: decodeSettings({ source: "local", commandPath: "/usr/local/bin/devin" }),
          }).pipe(
            Effect.provideService(
              AcpRegistrySupport.AcpRegistryCatalog,
              readyNoProbeCatalog({
                status: "ready",
                agentId: "devin",
                version: null,
                distribution: "local",
              }),
            ),
          );
          const initialLocalFiber = yield* devinLocal.snapshot.streamChanges.pipe(
            Stream.filter((s) => s.installed && s.usageLimits !== undefined),
            Stream.runHead,
            Effect.forkScoped({ startImmediately: true }),
          );
          const initialLocal = Option.getOrThrow(yield* Fiber.join(initialLocalFiber));
          expect(requests).toHaveLength(2);
          expect(requests[1]?.body).toContain("sk-ws-local-override");
          expect(initialLocal.usageLimits?.windows.map((w) => w.id)).toEqual([
            DEVIN_DAILY_QUOTA_WINDOW_ID,
            DEVIN_WEEKLY_QUOTA_WINDOW_ID,
          ]);
          expect(initialLocal.usageLimits?.credentialFingerprint).not.toBe(
            initialRegistry.usageLimits?.credentialFingerprint,
          );

          // Non-Devin ACP makes 0 quota requests and has no usageLimits.
          const other = yield* AcpRegistryDriver.create({
            instanceId: otherId,
            displayName: "Other ACP",
            enabled: true,
            environment: [],
            config: decodeSettings({ agentId: "other-agent" }),
          }).pipe(
            Effect.provideService(
              AcpRegistrySupport.AcpRegistryCatalog,
              readyNoProbeCatalog({
                status: "ready",
                agentId: "other-agent",
                version: "1.0.0",
                distribution: "binary",
              }),
            ),
          );
          const otherSnapshot = yield* other.snapshot.refresh;
          expect(otherSnapshot.usageLimits).toBeUndefined();
          expect(requests).toHaveLength(2);
        }),
      ).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "updates plan windows on manual refresh and automatic interval refresh with one request per pass",
    () => {
      const files = new Map([[DEVIN_SYNTHETIC_CREDENTIALS, devinCredentialsToml("sk-ws-acct-a")]]);
      const responses = [
        devinQuotaBody({ dailyRemaining: 80, weeklyRemaining: 70 }),
        devinQuotaBody({ dailyRemaining: 65, weeklyRemaining: 60 }),
        devinQuotaBody({ dailyRemaining: 50, weeklyRemaining: 55 }),
      ];
      let callCount = 0;
      const layer = makeDevinQuotaLayer({
        files,
        runBackgroundWork: true,
        httpHandler: (request) =>
          Effect.sync(() => {
            const body = responses[callCount] ?? responses[responses.length - 1]!;
            callCount += 1;
            return jsonHttpResponse(request, 200, body);
          }),
      });

      return Effect.scoped(
        Effect.gen(function* () {
          const startMs = Date.parse("2026-11-22T03:00:00.000Z");
          yield* TestClock.setTime(startMs);
          const devin = yield* AcpRegistryDriver.create({
            instanceId: ProviderInstanceId.make("acpRegistry_devin"),
            displayName: "Devin",
            enabled: true,
            environment: [],
            config: decodeSettings({ agentId: "devin" }),
          }).pipe(
            Effect.provideService(
              AcpRegistrySupport.AcpRegistryCatalog,
              readyNoProbeCatalog({
                status: "ready",
                agentId: "devin",
                version: "1.0.0",
                distribution: "binary",
              }),
            ),
          );

          const firstFiber = yield* devin.snapshot.streamChanges.pipe(
            Stream.filter((s) => s.usageLimits?.windows[0]?.usedPercent === 20),
            Stream.runHead,
            Effect.forkScoped({ startImmediately: true }),
          );
          Option.getOrThrow(yield* Fiber.join(firstFiber));
          expect(callCount).toBe(1);

          yield* TestClock.adjust("1 minute");
          const manual = yield* devin.snapshot.refresh;
          expect(callCount).toBe(2);
          expect(manual.usageLimits?.windows.map((w) => w.usedPercent)).toEqual([35, 40]);

          const autoFiber = yield* devin.snapshot.streamChanges.pipe(
            Stream.filter((s) => s.usageLimits?.windows[0]?.usedPercent === 50),
            Stream.runHead,
            Effect.forkScoped({ startImmediately: true }),
          );
          yield* TestClock.adjust("5 minutes");
          const automatic = Option.getOrThrow(yield* Fiber.join(autoFiber));
          expect(callCount).toBe(3);
          expect(automatic.usageLimits?.windows.map((w) => w.usedPercent)).toEqual([50, 45]);
        }),
      ).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "fails honestly without fabricated 0% when credentials are missing, and restores unavailable status after rate-limit expiry",
    () => {
      const files = new Map<string, string>();
      let httpCalls = 0;
      const layer = makeDevinQuotaLayer({
        files,
        httpHandler: (request) =>
          Effect.sync(() => {
            httpCalls += 1;
            return jsonHttpResponse(request, 500, "{}");
          }),
      });

      return Effect.scoped(
        Effect.gen(function* () {
          const startMs = Date.parse("2026-11-22T03:09:00.000Z");
          const resetAt = "2026-11-22T03:16:00.000Z";
          yield* TestClock.setTime(startMs);
          const coordinator = yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;
          const devinId = ProviderInstanceId.make("acpRegistry_devin");

          const devin = yield* AcpRegistryDriver.create({
            instanceId: devinId,
            displayName: "Devin",
            enabled: true,
            environment: [],
            config: decodeSettings({ agentId: "devin" }),
          }).pipe(
            Effect.provideService(
              AcpRegistrySupport.AcpRegistryCatalog,
              readyNoProbeCatalog({
                status: "ready",
                agentId: "devin",
                version: "1.0.0",
                distribution: "binary",
              }),
            ),
          );

          const initialFiber = yield* devin.snapshot.streamChanges.pipe(
            Stream.filter((s) => s.installed),
            Stream.runHead,
            Effect.forkScoped({ startImmediately: true }),
          );
          const ready = Option.getOrThrow(yield* Fiber.join(initialFiber));
          expect(httpCalls).toBe(0);
          expect(ready.usageLimits).toEqual({
            checkedAt: "2026-11-22T03:09:00.000Z",
            windows: [],
            unavailable: { reason: "unsupported" },
          });

          const externalBreaker = createUsageLimitCircuitBreaker();
          yield* coordinator.attachUsageLimitBreaker(externalBreaker);

          const limitedFiber = yield* devin.snapshot.streamChanges.pipe(
            Stream.filter(
              (s) =>
                s.usageLimits?.windows.some((w) => w.id === DEVIN_RATE_LIMIT_WINDOW_ID) === true,
            ),
            Stream.runHead,
            Effect.forkScoped({ startImmediately: true }),
          );
          externalBreaker.recordFailure({
            instanceId: devinId,
            model: "swe-2-high",
            resetAt,
            nowMs: startMs,
          });
          const limited = Option.getOrThrow(yield* Fiber.join(limitedFiber));
          expect(httpCalls).toBe(0);
          expect(limited.usageLimits).toEqual({
            checkedAt: "2026-11-22T03:09:00.000Z",
            windows: [
              {
                id: DEVIN_RATE_LIMIT_WINDOW_ID,
                kind: "session",
                label: "Rate limit",
                usedPercent: 100,
                resetsAt: resetAt,
                modelIds: ["swe-2-high"],
              },
            ],
          });

          const recoveredFiber = yield* devin.snapshot.streamChanges.pipe(
            Stream.filter((s) => s.usageLimits?.unavailable?.reason === "unsupported"),
            Stream.runHead,
            Effect.forkScoped({ startImmediately: true }),
          );
          yield* TestClock.adjust("7 minutes");
          const recovered = Option.getOrThrow(yield* Fiber.join(recoveredFiber));
          expect(httpCalls).toBe(0);
          expect(recovered.usageLimits).toEqual({
            checkedAt: "2026-11-22T03:09:00.000Z",
            windows: [],
            unavailable: { reason: "unsupported" },
          });
        }),
      ).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "retains previous plan on same-account transient failure, clears on account change or 401 rejection, and prevents generic stale resurrection",
    () => {
      const files = new Map([[DEVIN_SYNTHETIC_CREDENTIALS, devinCredentialsToml("sk-ws-acct-a")]]);
      let nextStatus = 200;
      let nextBody = devinQuotaBody({ dailyRemaining: 70, weeklyRemaining: 30 });
      const layer = makeDevinQuotaLayer({
        files,
        httpHandler: (request) =>
          Effect.sync(() => jsonHttpResponse(request, nextStatus, nextBody)),
      });

      return Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-11-22T03:00:00.000Z"));
          const devin = yield* AcpRegistryDriver.create({
            instanceId: ProviderInstanceId.make("acpRegistry_devin"),
            displayName: "Devin",
            enabled: true,
            environment: [],
            config: decodeSettings({ agentId: "devin" }),
          }).pipe(
            Effect.provideService(
              AcpRegistrySupport.AcpRegistryCatalog,
              readyNoProbeCatalog({
                status: "ready",
                agentId: "devin",
                version: "1.0.0",
                distribution: "binary",
              }),
            ),
          );

          const initialFiber = yield* devin.snapshot.streamChanges.pipe(
            Stream.filter((s) => s.usageLimits?.windows.length === 2),
            Stream.runHead,
            Effect.forkScoped({ startImmediately: true }),
          );
          const initial = Option.getOrThrow(yield* Fiber.join(initialFiber));
          const acctAFingerprint = initial.usageLimits?.credentialFingerprint;
          expect(acctAFingerprint).toBeTypeOf("string");
          expect(initial.usageLimits?.checkedAt).toBe("2026-11-22T03:00:00.000Z");

          // Same-account transient 500 preserves previous windows, fingerprint, and original timestamp.
          yield* TestClock.adjust("2 minutes");
          nextStatus = 500;
          nextBody = '{"message":"transient outage"}';
          const afterTransient = yield* devin.snapshot.refresh;
          expect(afterTransient.usageLimits).toEqual(initial.usageLimits);

          // Switching to Account B whose probe fails transiently clears Account A (no stale resurrection).
          yield* TestClock.adjust("1 minute");
          files.set(DEVIN_SYNTHETIC_CREDENTIALS, devinCredentialsToml("sk-ws-acct-b"));
          const afterAccountBFailure = yield* devin.snapshot.refresh;
          expect(afterAccountBFailure.usageLimits?.windows).toEqual([]);
          expect(afterAccountBFailure.usageLimits?.unavailable?.reason).toBe("probeFailed");
          expect(afterAccountBFailure.usageLimits?.credentialFingerprint).not.toBe(
            acctAFingerprint,
          );

          // Account B succeeds, then is rejected with 401: clears Account B windows honestly.
          yield* TestClock.adjust("1 minute");
          nextStatus = 200;
          nextBody = devinQuotaBody({ dailyRemaining: 90, weeklyRemaining: 85 });
          const acctBOk = yield* devin.snapshot.refresh;
          expect(acctBOk.usageLimits?.windows.map((w) => w.usedPercent)).toEqual([10, 15]);

          yield* TestClock.adjust("1 minute");
          nextStatus = 401;
          nextBody = '{"code":"unauthenticated"}';
          const acctBUnauthorized = yield* devin.snapshot.refresh;
          expect(acctBUnauthorized.usageLimits?.windows).toEqual([]);
          expect(acctBUnauthorized.usageLimits?.unavailable).toEqual({
            reason: "probeFailed",
            message: "Devin CLI login was rejected. Sign in again to read plan quota.",
          });
        }),
      ).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "discards late quota results after auth invalidation and suppresses quota probes during invalidation",
    () => {
      const files = new Map([[DEVIN_SYNTHETIC_CREDENTIALS, devinCredentialsToml("sk-ws-acct-a")]]);
      let httpCalls = 0;
      const started = Deferred.makeUnsafe<void>();
      const release = Deferred.makeUnsafe<void>();
      const layer = makeDevinQuotaLayer({
        files,
        httpHandler: (request) =>
          Effect.gen(function* () {
            httpCalls += 1;
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(release);
            return jsonHttpResponse(
              request,
              200,
              devinQuotaBody({ dailyRemaining: 20, weeklyRemaining: 10 }),
            );
          }),
      });

      return Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-11-22T03:00:00.000Z"));
          const devin = yield* AcpRegistryDriver.create({
            instanceId: ProviderInstanceId.make("acpRegistry_devin"),
            displayName: "Devin",
            enabled: true,
            environment: [],
            config: decodeSettings({ agentId: "devin" }),
          }).pipe(
            Effect.provideService(
              AcpRegistrySupport.AcpRegistryCatalog,
              readyNoProbeCatalog({
                status: "ready",
                agentId: "devin",
                version: "1.0.0",
                distribution: "binary",
              }),
            ),
          );

          // Wait until the initial readiness check has sent its HTTP request and is suspended.
          yield* Deferred.await(started);
          expect(httpCalls).toBe(1);

          // Start auth.invalidate while that request is still in flight.
          const invalidateFiber = yield* (devin.auth?.invalidate ?? Effect.void).pipe(
            Effect.forkScoped({ startImmediately: true }),
          );
          // Now let the stale in-flight response resolve.
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(invalidateFiber);

          // Invalidation suppressed its own refresh probe (still 1 HTTP call) and discarded the stale response.
          expect(httpCalls).toBe(1);
          expect((yield* devin.snapshot.getSnapshot).usageLimits).toBeUndefined();

          // A subsequent manual refresh loads the current plan, and logout clears it with 0 quota requests.
          const refreshed = yield* devin.snapshot.refresh;
          expect(httpCalls).toBe(2);
          expect(refreshed.usageLimits?.windows.map((w) => w.id)).toEqual([
            DEVIN_DAILY_QUOTA_WINDOW_ID,
            DEVIN_WEEKLY_QUOTA_WINDOW_ID,
          ]);
          const logoutResult = yield* Effect.result(
            devin.auth?.logout(Effect.void) ?? Effect.die("missing auth"),
          );
          expect(logoutResult._tag).toBe("Failure");
          expect(httpCalls).toBe(2);
          expect((yield* devin.snapshot.getSnapshot).usageLimits).toBeUndefined();
        }),
      ).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "preserves plan fingerprint, percentages, and timestamp across live rate-limit failures, refreshes, and expiry",
    () => {
      const files = new Map([[DEVIN_SYNTHETIC_CREDENTIALS, devinCredentialsToml("sk-ws-acct-a")]]);
      let httpCalls = 0;
      const layer = makeDevinQuotaLayer({
        files,
        httpHandler: (request) =>
          Effect.sync(() => {
            httpCalls += 1;
            const dailyRemaining = httpCalls === 1 ? 75 : 60;
            const weeklyRemaining = httpCalls === 1 ? 0 : 0;
            return jsonHttpResponse(
              request,
              200,
              devinQuotaBody({ dailyRemaining, weeklyRemaining }),
            );
          }),
      });

      return Effect.scoped(
        Effect.gen(function* () {
          const startMs = Date.parse("2026-11-22T03:00:00.000Z");
          const resetAt = "2026-11-22T03:10:00.000Z";
          yield* TestClock.setTime(startMs);
          const coordinator = yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;
          const devinId = ProviderInstanceId.make("acpRegistry_devin");

          const devin = yield* AcpRegistryDriver.create({
            instanceId: devinId,
            displayName: "Devin",
            enabled: true,
            environment: [],
            config: decodeSettings({ agentId: "devin" }),
          }).pipe(
            Effect.provideService(
              AcpRegistrySupport.AcpRegistryCatalog,
              readyNoProbeCatalog({
                status: "ready",
                agentId: "devin",
                version: "1.0.0",
                distribution: "binary",
              }),
            ),
          );

          const initialFiber = yield* devin.snapshot.streamChanges.pipe(
            Stream.filter((s) => s.usageLimits?.windows.length === 2),
            Stream.runHead,
            Effect.forkScoped({ startImmediately: true }),
          );
          const initial = Option.getOrThrow(yield* Fiber.join(initialFiber));
          const fingerprint = initial.usageLimits?.credentialFingerprint;
          expect(httpCalls).toBe(1);

          const externalBreaker = createUsageLimitCircuitBreaker();
          yield* coordinator.attachUsageLimitBreaker(externalBreaker);

          // Advance 2 minutes and record a model-scoped failure: 0 HTTP requests, plan timestamp preserved.
          yield* TestClock.adjust("2 minutes");
          const limitedFiber = yield* devin.snapshot.streamChanges.pipe(
            Stream.filter((s) => s.usageLimits?.windows.length === 3),
            Stream.runHead,
            Effect.forkScoped({ startImmediately: true }),
          );
          externalBreaker.recordFailure({
            instanceId: devinId,
            model: "claude-opus",
            resetAt,
            nowMs: startMs + 2 * 60_000,
          });
          const limited = Option.getOrThrow(yield* Fiber.join(limitedFiber));
          expect(httpCalls).toBe(1);
          expect(limited.usageLimits?.checkedAt).toBe("2026-11-22T03:00:00.000Z");
          expect(limited.usageLimits?.credentialFingerprint).toBe(fingerprint);
          expect(
            limited.usageLimits?.windows.map((w) => [w.id, w.usedPercent, w.modelIds]),
          ).toEqual([
            [DEVIN_DAILY_QUOTA_WINDOW_ID, 25, undefined],
            [DEVIN_RATE_LIMIT_WINDOW_ID, 100, ["claude-opus"]],
            [DEVIN_WEEKLY_QUOTA_WINDOW_ID, 100, undefined],
          ]);

          // Manual refresh during active failure updates plan windows while keeping active rate limit.
          yield* TestClock.adjust("2 minutes");
          const refreshedWhileLimited = yield* devin.snapshot.refresh;
          expect(httpCalls).toBe(2);
          expect(refreshedWhileLimited.usageLimits?.checkedAt).toBe("2026-11-22T03:04:00.000Z");
          expect(refreshedWhileLimited.usageLimits?.credentialFingerprint).toBe(fingerprint);
          expect(
            refreshedWhileLimited.usageLimits?.windows.map((w) => [w.id, w.usedPercent]),
          ).toEqual([
            [DEVIN_DAILY_QUOTA_WINDOW_ID, 40],
            [DEVIN_RATE_LIMIT_WINDOW_ID, 100],
            [DEVIN_WEEKLY_QUOTA_WINDOW_ID, 100],
          ]);

          // Expiry removes only devin-rate-limit with 0 HTTP requests and keeps plan timestamp/fingerprint.
          const expiredFiber = yield* devin.snapshot.streamChanges.pipe(
            Stream.filter((s) => s.usageLimits?.windows.length === 2),
            Stream.runHead,
            Effect.forkScoped({ startImmediately: true }),
          );
          yield* TestClock.adjust("6 minutes");
          const afterExpiry = Option.getOrThrow(yield* Fiber.join(expiredFiber));
          expect(httpCalls).toBe(2);
          expect(afterExpiry.usageLimits?.checkedAt).toBe("2026-11-22T03:04:00.000Z");
          expect(afterExpiry.usageLimits?.credentialFingerprint).toBe(fingerprint);
          expect(afterExpiry.usageLimits?.windows.map((w) => [w.id, w.usedPercent])).toEqual([
            [DEVIN_DAILY_QUOTA_WINDOW_ID, 40],
            [DEVIN_WEEKLY_QUOTA_WINDOW_ID, 100],
          ]);
        }),
      ).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "prevents an in-flight 401 from overwriting a confirmed login while still clearing on a current-generation 401",
    () => {
      const files = new Map([[DEVIN_SYNTHETIC_CREDENTIALS, devinCredentialsToml("sk-ws-acct-a")]]);
      let httpCalls = 0;
      let nextStatus = 200;
      let pauseFirstConfirm = true;
      const oldRequestStarted = Deferred.makeUnsafe<void>();
      const releaseOld401 = Deferred.makeUnsafe<void>();
      const authPersisted = Deferred.makeUnsafe<void>();
      const releaseAuthPersist = Deferred.makeUnsafe<void>();

      const layer = makeDevinQuotaLayer({
        files,
        onAfterPersist: (filePath, data) =>
          Effect.gen(function* () {
            if (!pauseFirstConfirm || !filePath.includes("acp-auth-")) return;
            const parsed = JSON.parse(data) as { readonly authenticated?: boolean };
            if (parsed.authenticated !== true) return;
            pauseFirstConfirm = false;
            yield* Deferred.succeed(authPersisted, undefined);
            yield* Deferred.await(releaseAuthPersist);
          }),
        httpHandler: (request) =>
          Effect.gen(function* () {
            httpCalls += 1;
            if (httpCalls === 1) {
              yield* Deferred.succeed(oldRequestStarted, undefined);
              yield* Deferred.await(releaseOld401);
              return jsonHttpResponse(request, 401, '{"code":"unauthenticated"}');
            }
            if (nextStatus === 401) {
              return jsonHttpResponse(request, 401, '{"code":"unauthenticated"}');
            }
            return jsonHttpResponse(
              request,
              200,
              devinQuotaBody({ dailyRemaining: 88, weeklyRemaining: 66 }),
            );
          }),
      });

      const readPersistedAuth = () => {
        const entry = [...files.entries()].find(([filePath]) => filePath.includes("acp-auth-"));
        return entry
          ? (JSON.parse(entry[1]) as { readonly authenticated?: boolean }).authenticated
          : undefined;
      };

      return Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-11-22T03:00:00.000Z"));
          let capturedOnChanged: ((authenticated: boolean) => Effect.Effect<void>) | undefined;
          const originalMakeAuth = AcpRegistryAuth.makeAcpRegistryAuth;
          yield* Effect.acquireRelease(
            Effect.sync(() =>
              vi.spyOn(AcpRegistryAuth, "makeAcpRegistryAuth").mockImplementation((options) => {
                if (capturedOnChanged === undefined) {
                  capturedOnChanged = options.onChanged;
                }
                return originalMakeAuth(options);
              }),
            ),
            (spy) =>
              Effect.sync(() => {
                spy.mockRestore();
              }),
          );

          const createDevin = () =>
            AcpRegistryDriver.create({
              instanceId: ProviderInstanceId.make("acpRegistry_devin"),
              displayName: "Devin",
              enabled: true,
              environment: [],
              config: decodeSettings({ agentId: "devin" }),
            }).pipe(
              Effect.provideService(
                AcpRegistrySupport.AcpRegistryCatalog,
                readyNoProbeCatalog({
                  status: "ready",
                  agentId: "devin",
                  version: "1.0.0",
                  distribution: "binary",
                }),
              ),
            );

          const devin = yield* createDevin();
          yield* Deferred.await(oldRequestStarted);
          expect(capturedOnChanged).toBeDefined();

          files.set(DEVIN_SYNTHETIC_CREDENTIALS, devinCredentialsToml("sk-ws-acct-b"));
          const loginFiber = yield* capturedOnChanged!(true).pipe(
            Effect.forkScoped({ startImmediately: true }),
          );
          yield* Deferred.await(authPersisted);

          // Release the stale in-flight 401 while confirmation persistence is paused.
          yield* Deferred.succeed(releaseOld401, undefined);
          yield* TestClock.adjust(0);
          yield* Deferred.succeed(releaseAuthPersist, undefined);
          yield* Fiber.join(loginFiber);
          yield* TestClock.adjust(0);

          const live = yield* devin.snapshot.getSnapshot;
          expect(live.auth.status).toBe("authenticated");
          expect(readPersistedAuth()).toBe(true);
          expect(live.usageLimits?.windows.map((w) => [w.id, w.usedPercent])).toEqual([
            [DEVIN_DAILY_QUOTA_WINDOW_ID, 12],
            [DEVIN_WEEKLY_QUOTA_WINDOW_ID, 34],
          ]);

          // Persisted confirmation survives recreating the driver instance.
          const recreated = yield* createDevin();
          const recreatedSnapshot = yield* recreated.snapshot.refresh;
          expect(recreatedSnapshot.auth.status).toBe("authenticated");

          // A current-generation 401 must still clear confirmation live and on disk.
          nextStatus = 401;
          const afterCurrent401 = yield* devin.snapshot.refresh;
          expect(afterCurrent401.usageLimits?.windows).toEqual([]);
          expect(afterCurrent401.usageLimits?.unavailable?.reason).toBe("probeFailed");
          expect(afterCurrent401.auth.status).toBe("unknown");
          expect(readPersistedAuth()).toBe(false);

          const afterClearRecreated = yield* createDevin();
          const afterClearSnapshot = yield* afterClearRecreated.snapshot.refresh;
          expect(afterClearSnapshot.auth.status).toBe("unknown");
        }),
      ).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "fences stale background ACP discovery across confirmed login and reversed persistence while retaining current rejections and ordinary probe failures",
    () => {
      const files = new Map([[DEVIN_SYNTHETIC_CREDENTIALS, devinCredentialsToml("sk-ws-acct-a")]]);
      let pauseAuthValue: boolean | null = true;
      let nextQuota = { dailyRemaining: 88, weeklyRemaining: 66 };
      const oldDiscoveryStarted = Deferred.makeUnsafe<void>();
      const releaseOldDiscovery = Deferred.makeUnsafe<void>();
      const trueAuthPersisted = Deferred.makeUnsafe<void>();
      const releaseTrueAuthPersist = Deferred.makeUnsafe<void>();
      const falseAuthPersisted = Deferred.makeUnsafe<void>();
      const releaseFalseAuthPersist = Deferred.makeUnsafe<void>();

      let probeCallCount = 0;
      let armedProbe:
        | {
            readonly outcome: "authentication_failed" | "probe_failed";
            readonly message: string;
            readonly completed?: Deferred.Deferred<void>;
          }
        | undefined;

      const layer = makeDevinQuotaLayer({
        files,
        onAfterPersist: (filePath, data) =>
          Effect.gen(function* () {
            if (!filePath.includes("acp-auth-")) return;
            const parsed = JSON.parse(data) as { readonly authenticated?: boolean };
            if (pauseAuthValue === true && parsed.authenticated === true) {
              pauseAuthValue = null;
              yield* Deferred.succeed(trueAuthPersisted, undefined);
              yield* Deferred.await(releaseTrueAuthPersist);
            } else if (pauseAuthValue === false && parsed.authenticated === false) {
              pauseAuthValue = null;
              yield* Deferred.succeed(falseAuthPersisted, undefined);
              yield* Deferred.await(releaseFalseAuthPersist);
            }
          }),
        httpHandler: (request) =>
          Effect.sync(() => jsonHttpResponse(request, 200, devinQuotaBody(nextQuota))),
      });

      const readPersistedAuth = () => {
        const entry = [...files.entries()].find(([filePath]) => filePath.includes("acp-auth-"));
        return entry
          ? (JSON.parse(entry[1]) as { readonly authenticated?: boolean }).authenticated
          : undefined;
      };

      return Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-11-22T03:00:00.000Z"));
          let capturedOnChanged: ((authenticated: boolean) => Effect.Effect<void>) | undefined;
          const originalMakeAuth = AcpRegistryAuth.makeAcpRegistryAuth;
          yield* Effect.acquireRelease(
            Effect.sync(() =>
              vi.spyOn(AcpRegistryAuth, "makeAcpRegistryAuth").mockImplementation((options) => {
                if (capturedOnChanged === undefined) {
                  capturedOnChanged = options.onChanged;
                }
                return originalMakeAuth(options);
              }),
            ),
            (spy) =>
              Effect.sync(() => {
                spy.mockRestore();
              }),
          );
          yield* Effect.acquireRelease(
            Effect.sync(() =>
              vi.spyOn(AcpRegistryProbe, "probeAcpRegistryConfiguration").mockImplementation(() =>
                Effect.gen(function* () {
                  probeCallCount += 1;
                  if (probeCallCount === 1) {
                    yield* Deferred.succeed(oldDiscoveryStarted, undefined);
                    yield* Deferred.await(releaseOldDiscovery);
                    return yield* new AcpRegistryOperationError({
                      reason: "authentication_failed",
                      message: "Stale login expired",
                    });
                  }
                  const armed = armedProbe;
                  armedProbe = undefined;
                  if (armed) {
                    if (armed.completed) {
                      yield* Deferred.succeed(armed.completed, undefined);
                    }
                    return yield* new AcpRegistryOperationError({
                      reason: armed.outcome,
                      message: armed.message,
                    });
                  }
                  return yield* new AcpRegistryOperationError({
                    reason: "probe_failed",
                    message: "probe skipped in test",
                  });
                }),
              ),
            ),
            (spy) =>
              Effect.sync(() => {
                spy.mockRestore();
              }),
          );

          const createDevin = () =>
            AcpRegistryDriver.create({
              instanceId: ProviderInstanceId.make("acpRegistry_devin"),
              displayName: "Devin",
              enabled: true,
              environment: [],
              config: decodeSettings({ agentId: "devin" }),
            }).pipe(
              Effect.provideService(
                AcpRegistrySupport.AcpRegistryCatalog,
                readyNoProbeCatalog({
                  status: "ready",
                  agentId: "devin",
                  version: "1.0.0",
                  distribution: "binary",
                }),
              ),
            );

          const checkRecreatedAuth = () =>
            Effect.scoped(
              Effect.gen(function* () {
                const recreated = yield* createDevin();
                return (yield* recreated.snapshot.refresh).auth.status;
              }),
            );

          const devin = yield* createDevin();
          yield* Deferred.await(oldDiscoveryStarted);
          expect(capturedOnChanged).toBeDefined();

          // Track published snapshots to ensure no stale unauthenticated state is broadcast after login begins.
          const publishedAfterLogin: Array<ServerProvider> = [];
          let recordPublished = false;
          yield* Stream.runForEach(devin.snapshot.streamChanges, (snap) =>
            Effect.sync(() => {
              if (recordPublished) publishedAfterLogin.push(snap);
            }),
          ).pipe(Effect.forkScoped({ startImmediately: true }));

          // 1) Stale discovery authentication_failed lands while confirmed login persistence is paused.
          files.set(DEVIN_SYNTHETIC_CREDENTIALS, devinCredentialsToml("sk-ws-acct-b"));
          nextQuota = { dailyRemaining: 88, weeklyRemaining: 66 };
          recordPublished = true;
          const loginFiber = yield* capturedOnChanged!(true).pipe(
            Effect.forkScoped({ startImmediately: true }),
          );
          yield* Deferred.await(trueAuthPersisted);

          yield* Deferred.succeed(releaseOldDiscovery, undefined);
          yield* TestClock.adjust(0);
          yield* Deferred.succeed(releaseTrueAuthPersist, undefined);
          yield* Fiber.join(loginFiber);
          yield* TestClock.adjust(0);

          expect(publishedAfterLogin.some((s) => s.auth.status === "unauthenticated")).toBe(false);
          const liveAfterLogin = yield* devin.snapshot.getSnapshot;
          expect(liveAfterLogin.auth.status).toBe("authenticated");
          expect(readPersistedAuth()).toBe(true);
          expect(liveAfterLogin.usageLimits?.windows.map((w) => [w.id, w.usedPercent])).toEqual([
            [DEVIN_DAILY_QUOTA_WINDOW_ID, 12],
            [DEVIN_WEEKLY_QUOTA_WINDOW_ID, 34],
          ]);
          expect(yield* checkRecreatedAuth()).toBe("authenticated");

          // 2) Reversed order: an accepted false persistence is paused before a new login starts.
          pauseAuthValue = false;
          armedProbe = {
            outcome: "authentication_failed",
            message: "Prior session expired",
          };
          yield* devin.snapshot.refresh;
          yield* Deferred.await(falseAuthPersisted);

          publishedAfterLogin.length = 0;
          files.set(DEVIN_SYNTHETIC_CREDENTIALS, devinCredentialsToml("sk-ws-acct-c"));
          nextQuota = { dailyRemaining: 80, weeklyRemaining: 60 };
          const reversedLoginFiber = yield* capturedOnChanged!(true).pipe(
            Effect.forkScoped({ startImmediately: true }),
          );
          yield* TestClock.adjust(0);
          yield* Deferred.succeed(releaseFalseAuthPersist, undefined);
          yield* Fiber.join(reversedLoginFiber);
          yield* TestClock.adjust(0);

          expect(publishedAfterLogin.some((s) => s.auth.status === "unauthenticated")).toBe(false);
          const liveAfterReversedLogin = yield* devin.snapshot.getSnapshot;
          expect(liveAfterReversedLogin.auth.status).toBe("authenticated");
          expect(readPersistedAuth()).toBe(true);
          expect(
            liveAfterReversedLogin.usageLimits?.windows.map((w) => [w.id, w.usedPercent]),
          ).toEqual([
            [DEVIN_DAILY_QUOTA_WINDOW_ID, 20],
            [DEVIN_WEEKLY_QUOTA_WINDOW_ID, 40],
          ]);
          expect(yield* checkRecreatedAuth()).toBe("authenticated");

          // 3) A current-generation discovery authentication_failed still clears auth, persistence, and plan.
          const currentRejectFiber = yield* devin.snapshot.streamChanges.pipe(
            Stream.filter((s) => s.auth.status === "unauthenticated"),
            Stream.runHead,
            Effect.forkScoped({ startImmediately: true }),
          );
          armedProbe = {
            outcome: "authentication_failed",
            message: "Current session revoked",
          };
          yield* devin.snapshot.refresh;
          const rejectedSnapshot = Option.getOrThrow(yield* Fiber.join(currentRejectFiber));
          expect(rejectedSnapshot.auth.status).toBe("unauthenticated");
          expect(rejectedSnapshot.usageLimits).toBeUndefined();
          expect((yield* devin.snapshot.getSnapshot).auth.status).toBe("unauthenticated");
          expect((yield* devin.snapshot.getSnapshot).usageLimits).toBeUndefined();
          expect(readPersistedAuth()).toBe(false);
          expect(yield* checkRecreatedAuth()).toBe("unknown");

          // 4) Ordinary probe_failed preserves confirmed authentication and plan windows.
          files.set(DEVIN_SYNTHETIC_CREDENTIALS, devinCredentialsToml("sk-ws-acct-d"));
          nextQuota = { dailyRemaining: 75, weeklyRemaining: 55 };
          yield* capturedOnChanged!(true);
          yield* TestClock.adjust(0);
          expect(readPersistedAuth()).toBe(true);

          const ordinaryProbeCompleted = Deferred.makeUnsafe<void>();
          armedProbe = {
            outcome: "probe_failed",
            message: "Transient probe timeout",
            completed: ordinaryProbeCompleted,
          };
          yield* devin.snapshot.refresh;
          yield* Deferred.await(ordinaryProbeCompleted);
          yield* TestClock.adjust(0);

          const liveAfterProbeFailure = yield* devin.snapshot.getSnapshot;
          expect(liveAfterProbeFailure.auth.status).toBe("authenticated");
          expect(readPersistedAuth()).toBe(true);
          expect(
            liveAfterProbeFailure.usageLimits?.windows.map((w) => [w.id, w.usedPercent]),
          ).toEqual([
            [DEVIN_DAILY_QUOTA_WINDOW_ID, 25],
            [DEVIN_WEEKLY_QUOTA_WINDOW_ID, 45],
          ]);
          expect(yield* checkRecreatedAuth()).toBe("authenticated");
        }),
      ).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "publishes cleared usageLimits on streamChanges when auth or session-management logout fails while preserving the failure",
    () => {
      const files = new Map([[DEVIN_SYNTHETIC_CREDENTIALS, devinCredentialsToml("sk-ws-acct-a")]]);
      let httpCalls = 0;
      const layer = makeDevinQuotaLayer({
        files,
        httpHandler: (request) =>
          Effect.sync(() => {
            httpCalls += 1;
            return jsonHttpResponse(
              request,
              200,
              devinQuotaBody({ dailyRemaining: 70, weeklyRemaining: 50 }),
            );
          }),
      });

      return Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-11-22T03:00:00.000Z"));
          const devin = yield* AcpRegistryDriver.create({
            instanceId: ProviderInstanceId.make("acpRegistry_devin"),
            displayName: "Devin",
            enabled: true,
            environment: [],
            config: decodeSettings({ agentId: "devin" }),
          }).pipe(
            Effect.provideService(
              AcpRegistrySupport.AcpRegistryCatalog,
              readyNoProbeCatalog({
                status: "ready",
                agentId: "devin",
                version: "1.0.0",
                distribution: "binary",
              }),
            ),
          );

          const initialFiber = yield* devin.snapshot.streamChanges.pipe(
            Stream.filter((s) => s.usageLimits?.windows.length === 2),
            Stream.runHead,
            Effect.forkScoped({ startImmediately: true }),
          );
          Option.getOrThrow(yield* Fiber.join(initialFiber));
          expect(httpCalls).toBe(1);

          // Failed auth.logout must broadcast cleared usageLimits and preserve the failure.
          const clearedByAuthLogoutFiber = yield* devin.snapshot.streamChanges.pipe(
            Stream.filter((s) => s.usageLimits === undefined),
            Stream.runHead,
            Effect.forkScoped({ startImmediately: true }),
          );
          const authLogoutResult = yield* Effect.result(
            devin.auth?.logout(Effect.void) ?? Effect.die("missing auth"),
          );
          expect(authLogoutResult._tag).toBe("Failure");
          const clearedByAuthLogout = Option.getOrThrow(
            yield* Fiber.join(clearedByAuthLogoutFiber),
          );
          expect(clearedByAuthLogout.usageLimits).toBeUndefined();
          expect(httpCalls).toBe(1);

          // Reload plan windows, then verify failed acpSessionManagement.logout also broadcasts cleared usageLimits.
          const reloaded = yield* devin.snapshot.refresh;
          expect(reloaded.usageLimits?.windows.length).toBe(2);
          expect(httpCalls).toBe(2);

          const clearedBySessionLogoutFiber = yield* devin.snapshot.streamChanges.pipe(
            Stream.filter((s) => s.usageLimits === undefined),
            Stream.runHead,
            Effect.forkScoped({ startImmediately: true }),
          );
          const sessionLogoutResult = yield* Effect.result(
            devin.acpSessionManagement?.logout("/synthetic-cwd") ??
              Effect.die("missing acpSessionManagement"),
          );
          expect(sessionLogoutResult._tag).toBe("Failure");
          const clearedBySessionLogout = Option.getOrThrow(
            yield* Fiber.join(clearedBySessionLogoutFiber),
          );
          expect(clearedBySessionLogout.usageLimits).toBeUndefined();
          expect(httpCalls).toBe(2);
        }),
      ).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "refreshes cleared auth and usageLimits under quota suppression on successful auth and session-management logout",
    () => {
      const files = new Map([[DEVIN_SYNTHETIC_CREDENTIALS, devinCredentialsToml("sk-ws-acct-a")]]);
      let httpCalls = 0;
      let logoutCalls = 0;
      let allowLogoutResolve = false;
      const layer = makeDevinQuotaLayer({
        files,
        httpHandler: (request) =>
          Effect.sync(() => {
            httpCalls += 1;
            return jsonHttpResponse(
              request,
              200,
              devinQuotaBody({ dailyRemaining: 70, weeklyRemaining: 50 }),
            );
          }),
      });

      const readPersistedAuth = () => {
        const entry = [...files.entries()].find(([filePath]) => filePath.includes("acp-auth-"));
        return entry
          ? (JSON.parse(entry[1]) as { readonly authenticated?: boolean }).authenticated
          : undefined;
      };

      return Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-11-22T03:00:00.000Z"));
          let capturedOnChanged: ((authenticated: boolean) => Effect.Effect<void>) | undefined;
          const originalMakeAuth = AcpRegistryAuth.makeAcpRegistryAuth;
          yield* Effect.acquireRelease(
            Effect.sync(() =>
              vi.spyOn(AcpRegistryAuth, "makeAcpRegistryAuth").mockImplementation((options) => {
                if (capturedOnChanged === undefined) {
                  capturedOnChanged = options.onChanged;
                }
                return originalMakeAuth(options);
              }),
            ),
            (spy) =>
              Effect.sync(() => {
                spy.mockRestore();
              }),
          );
          const syntheticRuntime = {
            handleElicitation: () => Effect.void,
            logout: Effect.sync(() => {
              logoutCalls += 1;
              return {};
            }),
          } as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"];
          yield* Effect.acquireRelease(
            Effect.sync(() =>
              vi
                .spyOn(AcpSessionRuntime, "layer")
                .mockImplementation(() =>
                  Layer.succeed(AcpSessionRuntime.AcpSessionRuntime, syntheticRuntime),
                ),
            ),
            (spy) =>
              Effect.sync(() => {
                spy.mockRestore();
              }),
          );

          const baseCatalog = readyNoProbeCatalog({
            status: "ready",
            agentId: "devin",
            version: "1.0.0",
            distribution: "binary",
          });
          const catalog: AcpRegistrySupport.AcpRegistryCatalog["Service"] = {
            ...baseCatalog,
            resolve: (settings, cwd, environment) =>
              Effect.suspend(() =>
                allowLogoutResolve
                  ? Effect.succeed({
                      distribution: "binary" as const,
                      spawn: {
                        command: "/synthetic/devin",
                        args: [],
                        env: {},
                      },
                    })
                  : baseCatalog.resolve(settings, cwd, environment),
              ),
          };

          const devin = yield* AcpRegistryDriver.create({
            instanceId: ProviderInstanceId.make("acpRegistry_devin"),
            displayName: "Devin",
            enabled: true,
            environment: [],
            config: decodeSettings({ agentId: "devin" }),
          }).pipe(Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, catalog));

          const initialFiber = yield* devin.snapshot.streamChanges.pipe(
            Stream.filter((s) => s.usageLimits?.windows.length === 2),
            Stream.runHead,
            Effect.forkScoped({ startImmediately: true }),
          );
          Option.getOrThrow(yield* Fiber.join(initialFiber));
          expect(httpCalls).toBe(1);
          expect(capturedOnChanged).toBeDefined();

          const emitted: ServerProvider[] = [];
          yield* devin.snapshot.streamChanges.pipe(
            Stream.runForEach((next) =>
              Effect.sync(() => {
                emitted.push(next);
              }),
            ),
            Effect.forkScoped({ startImmediately: true }),
          );

          yield* capturedOnChanged!(true);
          yield* TestClock.adjust(0);
          const confirmedBeforeAuthLogout = yield* devin.snapshot.getSnapshot;
          expect(confirmedBeforeAuthLogout.auth.status).toBe("authenticated");
          expect(confirmedBeforeAuthLogout.usageLimits?.windows.length).toBe(2);
          expect(readPersistedAuth()).toBe(true);
          const callsBeforeAuthLogout = httpCalls;
          emitted.length = 0;

          // Successful auth.logout clears auth and plan with zero extra quota requests.
          allowLogoutResolve = true;
          yield* devin.auth?.logout(Effect.void) ?? Effect.die("missing auth");
          allowLogoutResolve = false;
          yield* TestClock.adjust(0);
          expect(emitted.length).toBeGreaterThan(0);
          const authLogoutLast = emitted.at(-1)!;
          expect(authLogoutLast.auth.status).toBe("unknown");
          expect(authLogoutLast.usageLimits).toBeUndefined();
          const currentAfterAuthLogout = yield* devin.snapshot.getSnapshot;
          expect(currentAfterAuthLogout.auth.status).toBe("unknown");
          expect(currentAfterAuthLogout.usageLimits).toBeUndefined();
          expect(readPersistedAuth()).toBe(false);
          expect(httpCalls).toBe(callsBeforeAuthLogout);
          expect(logoutCalls).toBe(1);

          // Re-confirm login, then verify successful acpSessionManagement.logout refreshes cleared auth and plan.
          yield* capturedOnChanged!(true);
          yield* TestClock.adjust(0);
          const confirmedBeforeSessionLogout = yield* devin.snapshot.getSnapshot;
          expect(confirmedBeforeSessionLogout.auth.status).toBe("authenticated");
          expect(confirmedBeforeSessionLogout.usageLimits?.windows.length).toBe(2);
          expect(readPersistedAuth()).toBe(true);
          const callsBeforeSessionLogout = httpCalls;
          emitted.length = 0;

          allowLogoutResolve = true;
          yield* (
            devin.acpSessionManagement?.logout("/synthetic-cwd") ??
              Effect.die("missing acpSessionManagement")
          );
          allowLogoutResolve = false;
          yield* TestClock.adjust(0);
          expect(emitted.length).toBeGreaterThan(0);
          const sessionLogoutLast = emitted.at(-1)!;
          expect(sessionLogoutLast.auth.status).toBe("unknown");
          expect(sessionLogoutLast.usageLimits).toBeUndefined();
          const currentAfterSessionLogout = yield* devin.snapshot.getSnapshot;
          expect(currentAfterSessionLogout.auth.status).toBe("unknown");
          expect(currentAfterSessionLogout.usageLimits).toBeUndefined();
          expect(readPersistedAuth()).toBe(false);
          expect(httpCalls).toBe(callsBeforeSessionLogout);
          expect(logoutCalls).toBe(2);
        }),
      ).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "sets explicit usageProviderKind on registry Devin, arbitrary local windowless Devin, and generic ACP snapshots",
    () => {
      const files = new Map<string, string>();
      const layer = makeDevinQuotaLayer({
        files,
        httpHandler: (request) =>
          Effect.die(new Error(`Unexpected quota HTTP call: ${request.url}`)),
      });

      return Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-11-22T03:00:00.000Z"));
          const registryDevin = yield* AcpRegistryDriver.create({
            instanceId: ProviderInstanceId.make("acpRegistry_devin"),
            displayName: "Devin",
            enabled: true,
            environment: [],
            config: decodeSettings({ agentId: "devin" }),
          }).pipe(
            Effect.provideService(
              AcpRegistrySupport.AcpRegistryCatalog,
              readyNoProbeCatalog({
                status: "ready",
                agentId: "devin",
                version: "1.0.0",
                distribution: "binary",
              }),
            ),
          );
          const localDevin = yield* AcpRegistryDriver.create({
            instanceId: ProviderInstanceId.make("acpRegistry_custom_box"),
            displayName: "My Local Agent",
            enabled: true,
            environment: [],
            config: decodeSettings({
              source: "local",
              agentId: "custom-local",
              commandPath: "/opt/devin/bin/devin",
            }),
          }).pipe(
            Effect.provideService(
              AcpRegistrySupport.AcpRegistryCatalog,
              readyNoProbeCatalog({
                status: "ready",
                agentId: "custom-local",
                version: null,
                distribution: "local",
              }),
            ),
          );
          const genericAcp = yield* AcpRegistryDriver.create({
            instanceId: ProviderInstanceId.make("acpRegistry_other"),
            displayName: "Other ACP",
            enabled: true,
            environment: [],
            config: decodeSettings({ agentId: "other-acp" }),
          }).pipe(
            Effect.provideService(
              AcpRegistrySupport.AcpRegistryCatalog,
              readyNoProbeCatalog({
                status: "ready",
                agentId: "other-acp",
                version: "2.0.0",
                distribution: "binary",
              }),
            ),
          );

          const registrySnapshot = yield* registryDevin.snapshot.refresh;
          expect(registrySnapshot.driver).toBe("acpRegistry");
          expect(registrySnapshot.usageProviderKind).toBe("devin");

          const localSnapshot = yield* localDevin.snapshot.refresh;
          expect(localSnapshot.driver).toBe("acpRegistry");
          expect(localSnapshot.usageProviderKind).toBe("devin");
          expect(localSnapshot.usageLimits).toEqual({
            checkedAt: "2026-11-22T03:00:00.000Z",
            windows: [],
            unavailable: { reason: "unsupported" },
          });

          const genericSnapshot = yield* genericAcp.snapshot.refresh;
          expect(genericSnapshot.driver).toBe("acpRegistry");
          expect(genericSnapshot.usageProviderKind).toBe("acpRegistry");
          expect(genericSnapshot.usageLimits).toBeUndefined();
        }),
      ).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "fences delayed failure-store lookups across failed and successful auth and session-management logout without extra quota probes",
    () => {
      const files = new Map([[DEVIN_SYNTHETIC_CREDENTIALS, devinCredentialsToml("sk-ws-acct-a")]]);
      let httpCalls = 0;
      let allowLogoutResolve = false;
      const layer = makeDevinQuotaLayer({
        files,
        httpHandler: (request) =>
          Effect.sync(() => {
            httpCalls += 1;
            return jsonHttpResponse(
              request,
              200,
              devinQuotaBody({ dailyRemaining: 70, weeklyRemaining: 50 }),
            );
          }),
      });

      const collectUntil = (
        queue: Queue.Queue<ServerProvider>,
        predicate: (snapshot: ServerProvider) => boolean,
      ) =>
        Effect.gen(function* () {
          const seen: Array<ServerProvider> = [];
          while (true) {
            const next = yield* Queue.take(queue);
            seen.push(next);
            if (predicate(next)) {
              return seen;
            }
          }
        });

      const hasCommand = (snapshot: ServerProvider, name: string) =>
        snapshot.slashCommands?.some((command) => command.name === name) === true;

      return Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-11-22T03:00:00.000Z"));
          let capturedOnChanged: ((authenticated: boolean) => Effect.Effect<void>) | undefined;
          const originalMakeAuth = AcpRegistryAuth.makeAcpRegistryAuth;
          yield* Effect.acquireRelease(
            Effect.sync(() =>
              vi.spyOn(AcpRegistryAuth, "makeAcpRegistryAuth").mockImplementation((options) => {
                if (capturedOnChanged === undefined) {
                  capturedOnChanged = options.onChanged;
                }
                return originalMakeAuth(options);
              }),
            ),
            (spy) =>
              Effect.sync(() => {
                spy.mockRestore();
              }),
          );
          const syntheticRuntime = {
            handleElicitation: () => Effect.void,
            logout: Effect.succeed({}),
          } as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"];
          yield* Effect.acquireRelease(
            Effect.sync(() =>
              vi
                .spyOn(AcpSessionRuntime, "layer")
                .mockImplementation(() =>
                  Layer.succeed(AcpSessionRuntime.AcpSessionRuntime, syntheticRuntime),
                ),
            ),
            (spy) =>
              Effect.sync(() => {
                spy.mockRestore();
              }),
          );

          const baseCoordinator =
            yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;
          let armedPause:
            | {
                readonly started: Deferred.Deferred<void>;
                readonly release: Deferred.Deferred<void>;
              }
            | undefined;
          const coordinator: AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator["Service"] =
            {
              ...baseCoordinator,
              getUsageLimitFailures: (instanceId, nowMs) =>
                Effect.gen(function* () {
                  const pause = armedPause;
                  if (pause !== undefined) {
                    armedPause = undefined;
                    yield* Deferred.succeed(pause.started, undefined);
                    yield* Deferred.await(pause.release);
                  }
                  return yield* baseCoordinator.getUsageLimitFailures(instanceId, nowMs);
                }),
            };

          const baseCatalog = readyNoProbeCatalog({
            status: "ready",
            agentId: "devin",
            version: "1.0.0",
            distribution: "binary",
          });
          const catalog: AcpRegistrySupport.AcpRegistryCatalog["Service"] = {
            ...baseCatalog,
            resolve: (settings, cwd, environment) =>
              Effect.suspend(() => {
                if (!allowLogoutResolve) {
                  return baseCatalog.resolve(settings, cwd, environment);
                }
                allowLogoutResolve = false;
                return Effect.succeed({
                  distribution: "binary" as const,
                  spawn: {
                    command: "/synthetic/devin",
                    args: [],
                    env: {},
                  },
                });
              }),
          };

          const devinId = ProviderInstanceId.make("acpRegistry_devin");
          const devin = yield* AcpRegistryDriver.create({
            instanceId: devinId,
            displayName: "Devin",
            enabled: true,
            environment: [],
            config: decodeSettings({ agentId: "devin" }),
          }).pipe(
            Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, catalog),
            Effect.provideService(
              AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator,
              coordinator,
            ),
          );

          const emissions = yield* Queue.unbounded<ServerProvider>();
          yield* devin.snapshot.streamChanges.pipe(
            Stream.runForEach((next) => Queue.offer(emissions, next).pipe(Effect.asVoid)),
            Effect.forkScoped({ startImmediately: true }),
          );

          yield* collectUntil(
            emissions,
            (s) => s.status === "warning" && s.usageLimits?.windows.length === 2,
          );
          expect(httpCalls).toBe(1);
          expect(capturedOnChanged).toBeDefined();

          const assertDelayedLookupFencedAfterLogout = <E>(input: {
            readonly label: string;
            readonly beforeCommand: string;
            readonly afterCommand: string;
            readonly runLogout: Effect.Effect<void, E>;
            readonly expectFailure: boolean;
            readonly expectedAuthStatus?: ServerProvider["auth"]["status"];
          }) =>
            Effect.gen(function* () {
              const callsBefore = httpCalls;
              const started = yield* Deferred.make<void>();
              const release = yield* Deferred.make<void>();
              armedPause = { started, release };

              yield* coordinator.publishAvailableCommands(devinId, {
                slashCommands: [{ name: input.beforeCommand }],
                skills: [],
              });
              yield* Deferred.await(started);

              const logoutResult = yield* Effect.result(input.runLogout);
              expect(logoutResult._tag, input.label).toBe(
                input.expectFailure ? "Failure" : "Success",
              );

              const cleared = yield* collectUntil(emissions, (s) => s.usageLimits === undefined);
              expect(cleared.at(-1)?.usageLimits, input.label).toBeUndefined();
              if (input.expectedAuthStatus !== undefined) {
                expect(cleared.at(-1)?.auth.status, input.label).toBe(input.expectedAuthStatus);
              }

              yield* Deferred.succeed(release, undefined);
              yield* coordinator.publishAvailableCommands(devinId, {
                slashCommands: [{ name: input.afterCommand }],
                skills: [],
              });
              const postClear = yield* collectUntil(emissions, (s) =>
                hasCommand(s, input.afterCommand),
              );
              for (const emission of postClear) {
                expect(emission.usageLimits, input.label).toBeUndefined();
                if (input.expectedAuthStatus !== undefined) {
                  expect(emission.auth.status, input.label).toBe(input.expectedAuthStatus);
                }
              }

              const current = yield* devin.snapshot.getSnapshot;
              expect(current.usageLimits, input.label).toBeUndefined();
              expect(hasCommand(current, input.afterCommand), input.label).toBe(true);
              if (input.expectedAuthStatus !== undefined) {
                expect(current.auth.status, input.label).toBe(input.expectedAuthStatus);
              }
              expect(httpCalls, input.label).toBe(callsBefore);
            });

          // 1) Failed auth.logout must clear while delayed lookup is paused and fence its late completion.
          yield* assertDelayedLookupFencedAfterLogout({
            label: "failed auth.logout",
            beforeCommand: "before-failed-auth-logout",
            afterCommand: "after-failed-auth-logout",
            runLogout: devin.auth?.logout(Effect.void) ?? Effect.die("missing auth"),
            expectFailure: true,
          });

          // Current-generation recovery restores plan windows before testing session-management logout.
          const recoveredAfterFailedAuth = yield* devin.snapshot.refresh;
          expect(recoveredAfterFailedAuth.usageLimits?.windows.length).toBe(2);
          yield* collectUntil(
            emissions,
            (s) => s.status === "warning" && s.usageLimits?.windows.length === 2,
          );

          // 2) Failed acpSessionManagement.logout must clear and fence its late completion.
          yield* assertDelayedLookupFencedAfterLogout({
            label: "failed acpSessionManagement.logout",
            beforeCommand: "before-failed-session-logout",
            afterCommand: "after-failed-session-logout",
            runLogout:
              devin.acpSessionManagement?.logout("/synthetic-cwd") ??
              Effect.die("missing acpSessionManagement"),
            expectFailure: true,
          });

          // 3) Successful auth.logout while a delayed lookup is paused.
          yield* capturedOnChanged!(true);
          yield* collectUntil(
            emissions,
            (s) =>
              s.status === "warning" &&
              s.auth.status === "authenticated" &&
              s.usageLimits?.windows.length === 2,
          );
          allowLogoutResolve = true;
          yield* assertDelayedLookupFencedAfterLogout({
            label: "successful auth.logout",
            beforeCommand: "before-ok-auth-logout",
            afterCommand: "after-ok-auth-logout",
            runLogout: devin.auth?.logout(Effect.void) ?? Effect.die("missing auth"),
            expectFailure: false,
            expectedAuthStatus: "unknown",
          });
          allowLogoutResolve = false;

          // 4) Successful acpSessionManagement.logout while a delayed lookup is paused.
          yield* capturedOnChanged!(true);
          yield* collectUntil(
            emissions,
            (s) =>
              s.status === "warning" &&
              s.auth.status === "authenticated" &&
              s.usageLimits?.windows.length === 2,
          );
          allowLogoutResolve = true;
          yield* assertDelayedLookupFencedAfterLogout({
            label: "successful acpSessionManagement.logout",
            beforeCommand: "before-ok-session-logout",
            afterCommand: "after-ok-session-logout",
            runLogout:
              devin.acpSessionManagement?.logout("/synthetic-cwd") ??
              Effect.die("missing acpSessionManagement"),
            expectFailure: false,
            expectedAuthStatus: "unknown",
          });
          allowLogoutResolve = false;

          // Final current-generation recovery still works after fenced clears.
          const finalRecovered = yield* devin.snapshot.refresh;
          expect(finalRecovered.usageLimits?.windows.map((w) => w.usedPercent)).toEqual([30, 50]);
        }),
      ).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "keeps direct getSnapshot and refresh results fresh when logout clears plan during delayed failure-store lookups",
    () => {
      const files = new Map([[DEVIN_SYNTHETIC_CREDENTIALS, devinCredentialsToml("sk-ws-acct-a")]]);
      let httpCalls = 0;
      const layer = makeDevinQuotaLayer({
        files,
        httpHandler: (request) =>
          Effect.sync(() => {
            httpCalls += 1;
            return jsonHttpResponse(
              request,
              200,
              devinQuotaBody({ dailyRemaining: 70, weeklyRemaining: 50 }),
            );
          }),
      });

      const collectUntil = (
        queue: Queue.Queue<ServerProvider>,
        predicate: (snapshot: ServerProvider) => boolean,
      ) =>
        Effect.gen(function* () {
          const seen: Array<ServerProvider> = [];
          while (true) {
            const next = yield* Queue.take(queue);
            seen.push(next);
            if (predicate(next)) {
              return seen;
            }
          }
        });

      const hasCommand = (snapshot: ServerProvider, name: string) =>
        snapshot.slashCommands?.some((command) => command.name === name) === true;

      return Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-11-22T03:00:00.000Z"));
          const baseCoordinator =
            yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;
          let pauseGate:
            | {
                readonly requiredCount: number;
                count: number;
                readonly started: Deferred.Deferred<void>;
                readonly release: Deferred.Deferred<void>;
              }
            | undefined;
          const coordinator: AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator["Service"] =
            {
              ...baseCoordinator,
              getUsageLimitFailures: (instanceId, nowMs) =>
                Effect.gen(function* () {
                  const gate = pauseGate;
                  if (gate !== undefined) {
                    gate.count += 1;
                    if (gate.count >= gate.requiredCount) {
                      yield* Deferred.succeed(gate.started, undefined);
                    }
                    yield* Deferred.await(gate.release);
                  }
                  return yield* baseCoordinator.getUsageLimitFailures(instanceId, nowMs);
                }),
            };

          const devinId = ProviderInstanceId.make("acpRegistry_devin");
          const devin = yield* AcpRegistryDriver.create({
            instanceId: devinId,
            displayName: "Devin",
            enabled: true,
            environment: [],
            config: decodeSettings({ agentId: "devin" }),
          }).pipe(
            Effect.provideService(
              AcpRegistrySupport.AcpRegistryCatalog,
              readyNoProbeCatalog({
                status: "ready",
                agentId: "devin",
                version: "1.0.0",
                distribution: "binary",
              }),
            ),
            Effect.provideService(
              AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator,
              coordinator,
            ),
          );

          const emissions = yield* Queue.unbounded<ServerProvider>();
          yield* devin.snapshot.streamChanges.pipe(
            Stream.runForEach((next) => Queue.offer(emissions, next).pipe(Effect.asVoid)),
            Effect.forkScoped({ startImmediately: true }),
          );

          yield* collectUntil(
            emissions,
            (s) => s.status === "warning" && s.usageLimits?.windows.length === 2,
          );
          expect(httpCalls).toBe(1);

          // 1) Direct getSnapshot paused in getUsageLimitFailures must not return obsolete plan after auth.logout.
          const getStarted = yield* Deferred.make<void>();
          const releaseGet = yield* Deferred.make<void>();
          pauseGate = { requiredCount: 1, count: 0, started: getStarted, release: releaseGet };
          const getSnapshotFiber = yield* devin.snapshot.getSnapshot.pipe(
            Effect.forkScoped({ startImmediately: true }),
          );
          yield* Deferred.await(getStarted);

          pauseGate = undefined;
          const authLogoutResult = yield* Effect.result(
            devin.auth?.logout(Effect.void) ?? Effect.die("missing auth"),
          );
          expect(authLogoutResult._tag).toBe("Failure");
          yield* collectUntil(emissions, (s) => s.usageLimits === undefined);

          yield* Deferred.succeed(releaseGet, undefined);
          const directRead = yield* Fiber.join(getSnapshotFiber);
          expect(directRead.usageLimits).toBeUndefined();
          expect(httpCalls).toBe(1);

          // 2) refresh paused in getUsageLimitFailures must not return or emit obsolete plan after session logout.
          const refreshStarted = yield* Deferred.make<void>();
          const releaseRefresh = yield* Deferred.make<void>();
          pauseGate = {
            requiredCount: 2,
            count: 0,
            started: refreshStarted,
            release: releaseRefresh,
          };
          const refreshFiber = yield* devin.snapshot.refresh.pipe(
            Effect.forkScoped({ startImmediately: true }),
          );
          yield* Deferred.await(refreshStarted);
          expect(httpCalls).toBe(2);

          pauseGate = undefined;
          const sessionLogoutResult = yield* Effect.result(
            devin.acpSessionManagement?.logout("/synthetic-cwd") ??
              Effect.die("missing acpSessionManagement"),
          );
          expect(sessionLogoutResult._tag).toBe("Failure");
          yield* collectUntil(emissions, (s) => s.usageLimits === undefined);

          yield* Deferred.succeed(releaseRefresh, undefined);
          const refreshed = yield* Fiber.join(refreshFiber);
          expect(refreshed.usageLimits).toBeUndefined();

          yield* coordinator.publishAvailableCommands(devinId, {
            slashCommands: [{ name: "after-refresh-logout" }],
            skills: [],
          });
          const postClear = yield* collectUntil(emissions, (s) =>
            hasCommand(s, "after-refresh-logout"),
          );
          for (const emission of postClear) {
            expect(emission.usageLimits).toBeUndefined();
          }
          expect((yield* devin.snapshot.getSnapshot).usageLimits).toBeUndefined();
          expect(httpCalls).toBe(2);
        }),
      ).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "discards in-flight plan refresh readings when provider status changes to unauthenticated or uninstalled during quota lookup",
    () => {
      const files = new Map([[DEVIN_SYNTHETIC_CREDENTIALS, devinCredentialsToml("sk-ws-acct-a")]]);
      let httpCalls = 0;
      let nextQuota = { dailyRemaining: 70, weeklyRemaining: 50 };
      let armedQuotaPause:
        | {
            readonly started: Deferred.Deferred<void>;
            readonly release: Deferred.Deferred<void>;
          }
        | undefined;
      const layer = makeDevinQuotaLayer({
        files,
        httpHandler: (request) =>
          Effect.gen(function* () {
            httpCalls += 1;
            const pause = armedQuotaPause;
            if (pause !== undefined) {
              armedQuotaPause = undefined;
              yield* Deferred.succeed(pause.started, undefined);
              yield* Deferred.await(pause.release);
            }
            return jsonHttpResponse(request, 200, devinQuotaBody(nextQuota));
          }),
      });

      const collectUntil = (
        queue: Queue.Queue<ServerProvider>,
        predicate: (snapshot: ServerProvider) => boolean,
      ) =>
        Effect.gen(function* () {
          const seen: Array<ServerProvider> = [];
          while (true) {
            const next = yield* Queue.take(queue);
            seen.push(next);
            if (predicate(next)) {
              return seen;
            }
          }
        });

      const hasCommand = (snapshot: ServerProvider, name: string) =>
        snapshot.slashCommands?.some((command) => command.name === name) === true;

      return Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-11-22T03:00:00.000Z"));
          let capturedOnChanged: ((authenticated: boolean) => Effect.Effect<void>) | undefined;
          const originalMakeAuth = AcpRegistryAuth.makeAcpRegistryAuth;
          yield* Effect.acquireRelease(
            Effect.sync(() =>
              vi.spyOn(AcpRegistryAuth, "makeAcpRegistryAuth").mockImplementation((options) => {
                if (capturedOnChanged === undefined) {
                  capturedOnChanged = options.onChanged;
                }
                return originalMakeAuth(options);
              }),
            ),
            (spy) =>
              Effect.sync(() => {
                spy.mockRestore();
              }),
          );

          let armedProbePause:
            | {
                readonly started: Deferred.Deferred<void>;
                readonly release: Deferred.Deferred<void>;
                readonly reason: "authentication_failed" | "probe_failed";
                readonly message: string;
              }
            | undefined;
          yield* Effect.acquireRelease(
            Effect.sync(() =>
              vi.spyOn(AcpRegistryProbe, "probeAcpRegistryConfiguration").mockImplementation(() =>
                Effect.gen(function* () {
                  const pause = armedProbePause;
                  if (pause !== undefined) {
                    armedProbePause = undefined;
                    yield* Deferred.succeed(pause.started, undefined);
                    yield* Deferred.await(pause.release);
                    return yield* new AcpRegistryOperationError({
                      reason: pause.reason,
                      message: pause.message,
                    });
                  }
                  return yield* new AcpRegistryOperationError({
                    reason: "probe_failed",
                    message: "probe skipped in test",
                  });
                }),
              ),
            ),
            (spy) =>
              Effect.sync(() => {
                spy.mockRestore();
              }),
          );

          const readyInspection: AcpRegistrySupport.AcpRegistryInspection = {
            status: "ready",
            agentId: "devin",
            version: "1.0.0",
            distribution: "binary",
          };
          const missingInspection: AcpRegistrySupport.AcpRegistryInspection = {
            status: "missing_runner",
            agentId: "devin",
            version: "1.0.0",
            distribution: "binary",
            runner: "devin",
          };
          let armedInspectPause:
            | {
                readonly started: Deferred.Deferred<void>;
                readonly release: Deferred.Deferred<void>;
                readonly result: AcpRegistrySupport.AcpRegistryInspection;
              }
            | undefined;
          let pendingInspectPauseAfterResolve:
            | {
                readonly started: Deferred.Deferred<void>;
                readonly release: Deferred.Deferred<void>;
                readonly result: AcpRegistrySupport.AcpRegistryInspection;
              }
            | undefined;
          let defaultInspection: AcpRegistrySupport.AcpRegistryInspection = readyInspection;
          const baseCatalog = readyNoProbeCatalog(readyInspection);
          const catalog: AcpRegistrySupport.AcpRegistryCatalog["Service"] = {
            ...baseCatalog,
            resolve: (settings, cwd, environment) =>
              Effect.suspend(() => {
                if (pendingInspectPauseAfterResolve !== undefined) {
                  armedInspectPause = pendingInspectPauseAfterResolve;
                  pendingInspectPauseAfterResolve = undefined;
                }
                return baseCatalog.resolve(settings, cwd, environment);
              }),
            inspect: () =>
              Effect.gen(function* () {
                const pause = armedInspectPause;
                if (pause !== undefined) {
                  armedInspectPause = undefined;
                  yield* Deferred.succeed(pause.started, undefined);
                  yield* Deferred.await(pause.release);
                  return pause.result;
                }
                return defaultInspection;
              }),
          };

          const coordinator = yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;
          const devinId = ProviderInstanceId.make("acpRegistry_devin");
          const devin = yield* AcpRegistryDriver.create({
            instanceId: devinId,
            displayName: "Devin",
            enabled: true,
            environment: [],
            config: decodeSettings({ agentId: "devin" }),
          }).pipe(Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, catalog));

          const emissions = yield* Queue.unbounded<ServerProvider>();
          yield* devin.snapshot.streamChanges.pipe(
            Stream.runForEach((next) => Queue.offer(emissions, next).pipe(Effect.asVoid)),
            Effect.forkScoped({ startImmediately: true }),
          );

          yield* collectUntil(
            emissions,
            (s) => s.status === "warning" && s.usageLimits?.windows.length === 2,
          );
          expect(capturedOnChanged).toBeDefined();

          // 1) Status becomes unauthenticated while a quota lookup is in flight during refresh.
          const unauthProbeStarted = yield* Deferred.make<void>();
          const releaseUnauthProbe = yield* Deferred.make<void>();
          armedProbePause = {
            started: unauthProbeStarted,
            release: releaseUnauthProbe,
            reason: "authentication_failed",
            message: "Devin session revoked",
          };
          yield* capturedOnChanged!(true);
          yield* Deferred.await(unauthProbeStarted);
          yield* collectUntil(
            emissions,
            (s) => s.auth.status === "authenticated" && s.usageLimits?.windows.length === 2,
          );

          const quotaDuringUnauthStarted = yield* Deferred.make<void>();
          const releaseQuotaDuringUnauth = yield* Deferred.make<void>();
          nextQuota = { dailyRemaining: 90, weeklyRemaining: 85 };
          armedQuotaPause = {
            started: quotaDuringUnauthStarted,
            release: releaseQuotaDuringUnauth,
          };
          const refreshDuringUnauthFiber = yield* devin.snapshot.refresh.pipe(
            Effect.forkScoped({ startImmediately: true }),
          );
          yield* Deferred.await(quotaDuringUnauthStarted);
          const callsBeforeUnauth = httpCalls;

          yield* Deferred.succeed(releaseUnauthProbe, undefined);
          const unauthBatch = yield* collectUntil(
            emissions,
            (s) => s.auth.status === "unauthenticated",
          );
          expect(unauthBatch.at(-1)?.usageLimits).toBeUndefined();

          yield* Deferred.succeed(releaseQuotaDuringUnauth, undefined);
          const refreshedDuringUnauth = yield* Fiber.join(refreshDuringUnauthFiber);
          expect(refreshedDuringUnauth.auth.status).not.toBe("authenticated");
          expect(refreshedDuringUnauth.usageLimits).toBeUndefined();

          yield* coordinator.publishAvailableCommands(devinId, {
            slashCommands: [{ name: "after-unauth-during-refresh" }],
            skills: [],
          });
          const postUnauth = yield* collectUntil(emissions, (s) =>
            hasCommand(s, "after-unauth-during-refresh"),
          );
          for (const emission of postUnauth) {
            expect(emission.auth.status).not.toBe("authenticated");
            expect(emission.usageLimits).toBeUndefined();
          }
          const currentAfterUnauth = yield* devin.snapshot.getSnapshot;
          expect(currentAfterUnauth.auth.status).not.toBe("authenticated");
          expect(currentAfterUnauth.usageLimits).toBeUndefined();
          expect(httpCalls).toBe(callsBeforeUnauth);

          // 2) Provider becomes uninstalled via enrichment while a quota lookup is in flight during refresh.
          nextQuota = { dailyRemaining: 65, weeklyRemaining: 55 };
          const inspectUnavailableStarted = yield* Deferred.make<void>();
          const releaseInspectUnavailable = yield* Deferred.make<void>();
          const quotaDuringMissingStarted = yield* Deferred.make<void>();
          const releaseQuotaDuringMissing = yield* Deferred.make<void>();
          pendingInspectPauseAfterResolve = {
            started: inspectUnavailableStarted,
            release: releaseInspectUnavailable,
            result: missingInspection,
          };
          const recoveredBeforeMissing = yield* devin.snapshot.refresh;
          expect(recoveredBeforeMissing.usageLimits?.windows.map((w) => w.usedPercent)).toEqual([
            35, 45,
          ]);
          yield* Deferred.await(inspectUnavailableStarted);
          yield* collectUntil(emissions, (s) => s.usageLimits?.windows.length === 2);

          nextQuota = { dailyRemaining: 95, weeklyRemaining: 90 };
          armedQuotaPause = {
            started: quotaDuringMissingStarted,
            release: releaseQuotaDuringMissing,
          };
          const refreshDuringMissingFiber = yield* devin.snapshot.refresh.pipe(
            Effect.forkScoped({ startImmediately: true }),
          );
          yield* Deferred.await(quotaDuringMissingStarted);
          const callsBeforeMissing = httpCalls;

          yield* Deferred.succeed(releaseInspectUnavailable, undefined);
          const missingBatch = yield* collectUntil(emissions, (s) => !s.installed);
          expect(missingBatch.at(-1)?.usageLimits).toBeUndefined();

          yield* Deferred.succeed(releaseQuotaDuringMissing, undefined);
          const refreshedDuringMissing = yield* Fiber.join(refreshDuringMissingFiber);
          expect(refreshedDuringMissing.usageLimits).toBeUndefined();

          yield* coordinator.publishAvailableCommands(devinId, {
            slashCommands: [{ name: "after-missing-during-refresh" }],
            skills: [],
          });
          const postMissing = yield* collectUntil(emissions, (s) =>
            hasCommand(s, "after-missing-during-refresh"),
          );
          for (const emission of postMissing) {
            expect(emission.usageLimits).toBeUndefined();
          }
          expect((yield* devin.snapshot.getSnapshot).usageLimits).toBeUndefined();
          expect(httpCalls).toBe(callsBeforeMissing);

          // Current-generation recovery restores plan windows once ready again.
          defaultInspection = readyInspection;
          nextQuota = { dailyRemaining: 80, weeklyRemaining: 75 };
          const recoveredAfterMissing = yield* devin.snapshot.refresh;
          expect(recoveredAfterMissing.usageLimits?.windows.map((w) => w.usedPercent)).toEqual([
            20, 25,
          ]);
        }),
      ).pipe(Effect.provide(layer));
    },
  );
});
