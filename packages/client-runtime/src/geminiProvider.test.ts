import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderLocalBudgetSnapshot,
} from "@egresscode/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  classifyGeminiAuthError,
  classifyGeminiProviderStatus,
  extractGeminiAdcLoginGuidance,
  extractGeminiAuthMode,
  extractGeminiProjectId,
  formatGeminiInstallStatus,
  geminiAuthErrorMessage,
  geminiBudgetNotices,
  geminiProviderStatusMessage,
  planGeminiAccountSave,
  resolveGeminiProviderStatus,
  resolveGeminiRefreshStatus,
  selectEnvironmentGeminiLocalBudget,
  validateGeminiApiKeyInput,
  validateGeminiProjectIdInput,
} from "./geminiProvider.ts";

function makeBudget(
  overrides: Partial<ServerProviderLocalBudgetSnapshot> = {},
): ServerProviderLocalBudgetSnapshot {
  return {
    scope: "application",
    periodStartAt: "2026-12-01T00:00:00.000Z",
    periodEndAt: "2027-01-01T00:00:00.000Z",
    anchorDay: 1,
    monthlySpendLimitMicroUsd: 25_000_000,
    settledSpendMicroUsd: 4_000_000,
    activeReservedMicroUsd: 1_000_000,
    unresolvedHoldMicroUsd: 0,
    totalCommittedMicroUsd: 5_000_000,
    remainingMicroUsd: 20_000_000,
    activeConcurrentRequests: 0,
    maxConcurrentRequests: 1,
    maxOutputTokens: 4_096,
    unresolvedRequestCount: 0,
    blockedByZeroCap: false,
    isLocalEstimateOnly: true,
    ...overrides,
  };
}

function makeProvider(overrides: Partial<ServerProvider> = {}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("gemini"),
    driver: ProviderDriverKind.make("gemini"),
    displayName: "Gemini API",
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: {
      status: "authenticated",
      type: "adc",
      label: "Vertex AI (my-gcp-project)",
      workspaceId: "my-gcp-project",
      canLogout: false,
    },
    checkedAt: "2026-12-15T12:00:00.000Z",
    models: [
      {
        slug: "gemini-3.1-flash-lite",
        name: "Gemini 3.1 Flash-Lite",
        isCustom: false,
        capabilities: null,
      },
      { slug: "gemini-3.5-flash", name: "Gemini 3.5 Flash", isCustom: false, capabilities: null },
    ],
    slashCommands: [],
    skills: [],
    setup: { canAuthenticate: false, canInstall: false },
    ...overrides,
  };
}

describe("geminiProvider client-runtime helpers", () => {
  it("validates Google Cloud project IDs and allows clearing with blank input", () => {
    expect(validateGeminiProjectIdInput("")).toEqual({ ok: true, gcpProjectId: "" });
    expect(validateGeminiProjectIdInput("   ")).toEqual({ ok: true, gcpProjectId: "" });
    expect(validateGeminiProjectIdInput("  my-gcp-project-42  ")).toEqual({
      ok: true,
      gcpProjectId: "my-gcp-project-42",
    });
    expect(validateGeminiProjectIdInput("My-Uppercase")).toEqual({
      ok: false,
      code: "invalid_format",
    });
    expect(validateGeminiProjectIdInput("short")).toEqual({
      ok: false,
      code: "invalid_format",
    });
    expect(validateGeminiProjectIdInput("trailing-dash-")).toEqual({
      ok: false,
      code: "invalid_format",
    });
    expect(validateGeminiProjectIdInput("../traversal")).toEqual({
      ok: false,
      code: "invalid_format",
    });
    expect(extractGeminiProjectId({ gcpProjectId: "  my-gcp-project  " })).toBe("my-gcp-project");
    expect(extractGeminiProjectId(null)).toBe("");
  });

  it("selects environment-wide localBudget from authenticated enabled Gemini instances without reading OpenAI", () => {
    const openAi = makeProvider({
      instanceId: ProviderInstanceId.make("openai"),
      driver: ProviderDriverKind.make("openai"),
      usageLimits: {
        checkedAt: "2026-12-15T14:00:00.000Z",
        windows: [],
        localBudget: makeBudget({ settledSpendMicroUsd: 9_999_999 }),
      },
    });
    const olderGemini = makeProvider({
      instanceId: ProviderInstanceId.make("gemini_a"),
      usageLimits: {
        checkedAt: "2026-12-15T11:00:00.000Z",
        windows: [],
        localBudget: makeBudget({ settledSpendMicroUsd: 1_000_000 }),
      },
    });
    const newerGemini = makeProvider({
      instanceId: ProviderInstanceId.make("gemini_b"),
      usageLimits: {
        checkedAt: "2026-12-15T12:00:00.000Z",
        windows: [],
        localBudget: makeBudget({ settledSpendMicroUsd: 2_500_000 }),
      },
    });
    const unauthGemini = makeProvider({
      instanceId: ProviderInstanceId.make("gemini_c"),
      auth: { status: "unauthenticated", canLogout: false },
      usageLimits: {
        checkedAt: "2026-12-15T15:00:00.000Z",
        windows: [],
        localBudget: makeBudget({ settledSpendMicroUsd: 8_888_888 }),
      },
    });

    expect(selectEnvironmentGeminiLocalBudget([openAi])).toBeNull();
    expect(
      selectEnvironmentGeminiLocalBudget([openAi, olderGemini, newerGemini, unauthGemini])
        ?.settledSpendMicroUsd,
    ).toBe(2_500_000);
  });

  it("classifies Gemini API status and produces localized status messages", () => {
    const disabled = makeProvider({ enabled: false, status: "warning" });
    expect(classifyGeminiProviderStatus(disabled)).toBe("disabled");
    expect(geminiProviderStatusMessage("disabled", { environmentLabel: "Mac Studio" })).toContain(
      "Disabled",
    );

    const missingProject = makeProvider({
      auth: { status: "unauthenticated", canLogout: false },
      models: [],
      message:
        "Configure a Google Cloud project ID in Gemini API settings to verify Vertex AI access.",
    });
    expect(classifyGeminiProviderStatus(missingProject, "")).toBe("missing_project");

    const adcMissing = makeProvider({
      auth: { status: "unauthenticated", canLogout: false },
      models: [],
      message:
        "Google Application Default Credentials not found; run gcloud auth application-default login.",
    });
    expect(classifyGeminiProviderStatus(adcMissing, "my-gcp-project")).toBe("adc_missing");
    expect(
      geminiProviderStatusMessage("adc_missing", { environmentLabel: "Mac Studio" }),
    ).toContain("gcloud auth application-default login");

    const ready = makeProvider();
    expect(classifyGeminiProviderStatus(ready, "my-gcp-project")).toBe("ready");
    expect(
      geminiProviderStatusMessage("ready", {
        environmentLabel: "Mac Studio",
        projectId: "my-gcp-project",
        modelCount: 2,
      }),
    ).toContain("my-gcp-project");

    // Stale authenticated snapshot for project A must not classify as ready for project B,
    // cleared project, missing workspaceId, or non-Gemini driver.
    expect(classifyGeminiProviderStatus(ready, "other-gcp-project")).toBe("verifying");
    expect(classifyGeminiProviderStatus(ready, "")).toBe("missing_project");
    expect(
      classifyGeminiProviderStatus(
        makeProvider({ auth: { status: "authenticated", canLogout: false } }),
        "my-gcp-project",
      ),
    ).toBe("error");
    expect(
      classifyGeminiProviderStatus(
        makeProvider({ driver: ProviderDriverKind.make("openai") }),
        "my-gcp-project",
      ),
    ).toBe("error");
  });

  it("emits threshold alerts for Gemini budgets without OpenAI grant notices", () => {
    expect(geminiBudgetNotices(makeBudget({ monthlySpendLimitMicroUsd: 0 }))).toEqual([]);
    expect(
      geminiBudgetNotices(
        makeBudget({ monthlySpendLimitMicroUsd: 10_000_000, totalCommittedMicroUsd: 7_500_000 }),
      ),
    ).toEqual(["Budget alert · 75% committed"]);
  });

  it("plans Gemini add, edit, clear-project, and managed-policy mutations cleanly", () => {
    // New Gemini accounts default to projectless Google Cloud API key mode and never persist apiKey in config.
    const createdDefaultKey = planGeminiAccountSave({
      providerInstances: {},
      policy: null,
      instanceId: null,
      draft: { name: "Gemini API", gcpProjectId: "my-gcp-project", enabled: false },
    });
    expect("mutation" in createdDefaultKey && createdDefaultKey.mutation).toEqual({
      operation: "create",
      instanceId: ProviderInstanceId.make("gemini"),
      instance: {
        driver: ProviderDriverKind.make("gemini"),
        enabled: false,
        displayName: "Gemini API",
        config: { enabled: false, authMode: "api-key" },
      },
    });
    expect(
      "mutation" in createdDefaultKey &&
        createdDefaultKey.mutation.operation === "create" &&
        typeof createdDefaultKey.mutation.instance.config === "object" &&
        createdDefaultKey.mutation.instance.config !== null &&
        "apiKey" in createdDefaultKey.mutation.instance.config,
    ).toBe(false);

    // Explicit ADC creation preserves validated gcpProjectId and records authMode: "adc".
    const createdAdc = planGeminiAccountSave({
      providerInstances: {},
      policy: null,
      instanceId: null,
      draft: {
        name: "Gemini API",
        authMode: "adc",
        gcpProjectId: "my-gcp-project",
        enabled: false,
      },
    });
    expect("mutation" in createdAdc && createdAdc.mutation).toEqual({
      operation: "create",
      instanceId: ProviderInstanceId.make("gemini"),
      instance: {
        driver: ProviderDriverKind.make("gemini"),
        enabled: false,
        displayName: "Gemini API",
        config: { enabled: false, authMode: "adc", gcpProjectId: "my-gcp-project" },
      },
    });

    // Updating a legacy ADC instance (without explicit authMode) preserves ADC mode, strips stray apiKey, and allows clearing project ID.
    const cleared = planGeminiAccountSave({
      providerInstances: {
        [ProviderInstanceId.make("gemini")]: {
          driver: ProviderDriverKind.make("gemini"),
          enabled: true,
          displayName: "Gemini Work",
          config: { enabled: true, gcpProjectId: "my-gcp-project", apiKey: "should-strip" },
        },
      },
      policy: null,
      instanceId: ProviderInstanceId.make("gemini"),
      draft: { name: "Gemini Work", gcpProjectId: "   ", enabled: true },
    });
    expect("mutation" in cleared && cleared.mutation).toEqual({
      operation: "upsert",
      instanceId: ProviderInstanceId.make("gemini"),
      instance: {
        driver: ProviderDriverKind.make("gemini"),
        enabled: true,
        displayName: "Gemini Work",
        config: { enabled: true, authMode: "adc" },
      },
    });

    // Invalid project IDs are rejected in ADC mode.
    const invalid = planGeminiAccountSave({
      providerInstances: {},
      policy: null,
      instanceId: null,
      draft: { name: "Gemini API", authMode: "adc", gcpProjectId: "BAD_PROJECT", enabled: false },
    });
    expect("error" in invalid).toBe(true);
  });

  it("rejects updating a matching instance owned by OpenAI or another non-Gemini driver", () => {
    const openAiId = ProviderInstanceId.make("gemini_work");
    const openAiMismatch = planGeminiAccountSave({
      providerInstances: {
        [openAiId]: {
          driver: ProviderDriverKind.make("openai"),
          enabled: true,
          displayName: "OpenAI Work",
          config: { enabled: true, organizationId: "org-123" },
        },
      },
      policy: null,
      instanceId: openAiId,
      draft: { name: "Gemini Work", gcpProjectId: "my-gcp-project", enabled: true },
    });
    expect("error" in openAiMismatch).toBe(true);
    expect("mutation" in openAiMismatch).toBe(false);

    const claudeId = ProviderInstanceId.make("claude_work");
    const claudeMismatch = planGeminiAccountSave({
      providerInstances: {
        [claudeId]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: true,
          displayName: "Claude Work",
          config: { homePath: "~/.claude-work" },
        },
      },
      policy: null,
      instanceId: claudeId,
      draft: { name: "Gemini Work", gcpProjectId: "my-gcp-project", enabled: false },
    });
    expect("error" in claudeMismatch).toBe(true);
    expect("mutation" in claudeMismatch).toBe(false);
  });

  it("resolves verification status and suppresses models on stale, mismatched, disabled, or invalid snapshots", () => {
    const geminiId = ProviderInstanceId.make("gemini");
    const otherId = ProviderInstanceId.make("gemini_other");
    const configA = {
      driver: ProviderDriverKind.make("gemini"),
      enabled: true,
      config: { enabled: true, gcpProjectId: "project-a" },
    };
    const configB = {
      driver: ProviderDriverKind.make("gemini"),
      enabled: true,
      config: { enabled: true, gcpProjectId: "project-b" },
    };
    const providerA = makeProvider({
      instanceId: geminiId,
      auth: {
        status: "authenticated",
        type: "adc",
        label: "Vertex AI (project-a)",
        workspaceId: "project-a",
        canLogout: false,
      },
      models: [
        {
          slug: "gemini-3.1-flash-lite",
          name: "Gemini 3.1 Flash-Lite",
          isCustom: false,
          capabilities: null,
        },
      ],
    });
    const providerB = makeProvider({
      instanceId: geminiId,
      auth: {
        status: "authenticated",
        type: "adc",
        label: "Vertex AI (project-b)",
        workspaceId: "project-b",
        canLogout: false,
      },
      models: [
        {
          slug: "gemini-3.5-pro",
          name: "Gemini 3.5 Pro",
          isCustom: false,
          capabilities: null,
        },
      ],
    });

    // Valid matching verified state.
    expect(
      resolveGeminiProviderStatus({
        provider: providerA,
        expectedInstanceId: geminiId,
        configuredInstance: configA,
      }),
    ).toEqual({
      kind: "ready",
      authMode: "adc",
      projectId: "project-a",
      enabled: true,
      isSnapshotCurrent: true,
      isVerified: true,
      verifiedModels: ["gemini-3.1-flash-lite"],
    });

    // Settings B + stale provider A -> verifying, no models; refresh rejects stale A as error.
    const staleForB = resolveGeminiProviderStatus({
      provider: providerA,
      expectedInstanceId: geminiId,
      configuredInstance: configB,
    });
    expect(staleForB).toEqual({
      kind: "verifying",
      authMode: "adc",
      projectId: "project-b",
      enabled: true,
      isSnapshotCurrent: false,
      isVerified: false,
      verifiedModels: [],
    });
    expect(
      resolveGeminiRefreshStatus({
        provider: providerA,
        expectedInstanceId: geminiId,
        configuredInstance: configB,
      }),
    ).toEqual({
      kind: "error",
      authMode: "adc",
      projectId: "project-b",
      enabled: true,
      isSnapshotCurrent: false,
      isVerified: false,
      verifiedModels: [],
    });

    // Fresh provider B arrives separately -> ready with B's models.
    expect(
      resolveGeminiProviderStatus({
        provider: providerB,
        expectedInstanceId: geminiId,
        configuredInstance: configB,
      }),
    ).toEqual({
      kind: "ready",
      authMode: "adc",
      projectId: "project-b",
      enabled: true,
      isSnapshotCurrent: true,
      isVerified: true,
      verifiedModels: ["gemini-3.5-pro"],
    });

    // Provider B arrives before settings B (settings still A) -> suppressed until settings match.
    expect(
      resolveGeminiProviderStatus({
        provider: providerB,
        expectedInstanceId: geminiId,
        configuredInstance: configA,
      }),
    ).toEqual({
      kind: "verifying",
      authMode: "adc",
      projectId: "project-a",
      enabled: true,
      isSnapshotCurrent: false,
      isVerified: false,
      verifiedModels: [],
    });

    // Cleared config vs stale authenticated provider A -> missing_project, no fallback to A, no models.
    expect(
      resolveGeminiProviderStatus({
        provider: providerA,
        expectedInstanceId: geminiId,
        configuredInstance: {
          driver: ProviderDriverKind.make("gemini"),
          enabled: true,
          config: { enabled: true },
        },
      }),
    ).toEqual({
      kind: "missing_project",
      authMode: "adc",
      projectId: "",
      enabled: true,
      isSnapshotCurrent: false,
      isVerified: false,
      verifiedModels: [],
    });

    // Disabled config or absent instance vs stale enabled provider A -> disabled, no models.
    expect(
      resolveGeminiProviderStatus({
        provider: providerA,
        expectedInstanceId: geminiId,
        configuredInstance: {
          ...configA,
          enabled: false,
          config: { enabled: false, gcpProjectId: "project-a" },
        },
      }),
    ).toMatchObject({ kind: "disabled", enabled: false, isVerified: false, verifiedModels: [] });
    expect(
      resolveGeminiProviderStatus({
        provider: providerA,
        expectedInstanceId: geminiId,
        configuredInstance: null,
      }),
    ).toMatchObject({
      kind: "disabled",
      projectId: "",
      enabled: false,
      isVerified: false,
      verifiedModels: [],
    });

    // Invalid configured driver, invalid provider driver, wrong instanceId, missing provider, missing workspaceId.
    expect(
      resolveGeminiProviderStatus({
        provider: providerA,
        expectedInstanceId: geminiId,
        configuredInstance: {
          driver: ProviderDriverKind.make("openai"),
          enabled: true,
          config: { enabled: true },
        },
      }),
    ).toMatchObject({
      kind: "error",
      projectId: "",
      enabled: false,
      isVerified: false,
      verifiedModels: [],
    });
    expect(
      resolveGeminiProviderStatus({
        provider: providerA,
        expectedInstanceId: otherId,
        configuredInstance: configA,
      }),
    ).toMatchObject({ kind: "error", enabled: false, isVerified: false, verifiedModels: [] });
    expect(
      resolveGeminiRefreshStatus({
        provider: undefined,
        expectedInstanceId: geminiId,
        configuredInstance: configA,
      }),
    ).toMatchObject({ kind: "error", enabled: false, isVerified: false, verifiedModels: [] });
    expect(
      resolveGeminiProviderStatus({
        provider: makeProvider({
          instanceId: geminiId,
          auth: { status: "authenticated", canLogout: false },
        }),
        expectedInstanceId: geminiId,
        configuredInstance: configA,
      }),
    ).toMatchObject({ kind: "error", isVerified: false, verifiedModels: [] });

    // Valid error state (e.g. access_denied) and valid no_verified_models are preserved without models.
    expect(
      resolveGeminiProviderStatus({
        provider: makeProvider({
          instanceId: geminiId,
          auth: { status: "unauthenticated", canLogout: false },
          models: [],
          message: "403 permission denied for Vertex AI",
        }),
        expectedInstanceId: geminiId,
        configuredInstance: configB,
      }),
    ).toEqual({
      kind: "access_denied",
      authMode: "adc",
      projectId: "project-b",
      enabled: true,
      isSnapshotCurrent: true,
      isVerified: false,
      verifiedModels: [],
    });
    expect(
      resolveGeminiProviderStatus({
        provider: makeProvider({
          instanceId: geminiId,
          auth: { status: "authenticated", workspaceId: "project-b", canLogout: false },
          models: [],
        }),
        expectedInstanceId: geminiId,
        configuredInstance: configB,
      }),
    ).toEqual({
      kind: "no_verified_models",
      authMode: "adc",
      projectId: "project-b",
      enabled: true,
      isSnapshotCurrent: true,
      isVerified: false,
      verifiedModels: [],
    });
  });

  it("allows pendingDraft only to suppress verified status and never to establish verification over saved config", () => {
    const geminiId = ProviderInstanceId.make("gemini");
    const configA = {
      driver: ProviderDriverKind.make("gemini"),
      enabled: true,
      config: { enabled: true, gcpProjectId: "project-a" },
    };
    const configB = {
      driver: ProviderDriverKind.make("gemini"),
      enabled: true,
      config: { enabled: true, gcpProjectId: "project-b" },
    };
    const configCleared = {
      driver: ProviderDriverKind.make("gemini"),
      enabled: true,
      config: { enabled: true },
    };
    const configDisabled = {
      driver: ProviderDriverKind.make("gemini"),
      enabled: false,
      config: { enabled: false, gcpProjectId: "project-a" },
    };
    const providerA = makeProvider({
      instanceId: geminiId,
      auth: {
        status: "authenticated",
        type: "adc",
        label: "Vertex AI (project-a)",
        workspaceId: "project-a",
        canLogout: false,
      },
      models: [
        {
          slug: "gemini-3.1-flash-lite",
          name: "Gemini 3.1 Flash-Lite",
          isCustom: false,
          capabilities: null,
        },
      ],
    });
    const draftA = { gcpProjectId: "project-a", enabled: true };

    // Matching draft preserves valid verified state.
    expect(
      resolveGeminiProviderStatus({
        provider: providerA,
        expectedInstanceId: geminiId,
        configuredInstance: configA,
        pendingDraft: draftA,
      }),
    ).toEqual({
      kind: "ready",
      authMode: "adc",
      projectId: "project-a",
      enabled: true,
      isSnapshotCurrent: true,
      isVerified: true,
      verifiedModels: ["gemini-3.1-flash-lite"],
    });

    // Draft differing from current saved A suppresses verification and models.
    expect(
      resolveGeminiProviderStatus({
        provider: providerA,
        expectedInstanceId: geminiId,
        configuredInstance: configA,
        pendingDraft: { gcpProjectId: "project-b" },
      }),
    ).toEqual({
      kind: "verifying",
      authMode: "adc",
      projectId: "project-b",
      enabled: true,
      isSnapshotCurrent: false,
      isVerified: false,
      verifiedModels: [],
    });
    expect(
      resolveGeminiProviderStatus({
        provider: providerA,
        expectedInstanceId: geminiId,
        configuredInstance: configA,
        pendingDraft: { gcpProjectId: "" },
      }),
    ).toEqual({
      kind: "missing_project",
      authMode: "adc",
      projectId: "",
      enabled: true,
      isSnapshotCurrent: false,
      isVerified: false,
      verifiedModels: [],
    });
    expect(
      resolveGeminiProviderStatus({
        provider: providerA,
        expectedInstanceId: geminiId,
        configuredInstance: configA,
        pendingDraft: { gcpProjectId: "project-a", enabled: false },
      }),
    ).toEqual({
      kind: "disabled",
      authMode: "adc",
      projectId: "project-a",
      enabled: false,
      isSnapshotCurrent: false,
      isVerified: false,
      verifiedModels: [],
    });

    // Unsaved draft A must NEVER verify when persisted instance is B, cleared, disabled, absent, or wrong driver.
    expect(
      resolveGeminiProviderStatus({
        provider: providerA,
        expectedInstanceId: geminiId,
        configuredInstance: configB,
        pendingDraft: draftA,
      }),
    ).toEqual({
      kind: "verifying",
      authMode: "adc",
      projectId: "project-b",
      enabled: true,
      isSnapshotCurrent: false,
      isVerified: false,
      verifiedModels: [],
    });
    expect(
      resolveGeminiRefreshStatus({
        provider: providerA,
        expectedInstanceId: geminiId,
        configuredInstance: configB,
        pendingDraft: draftA,
      }),
    ).toEqual({
      kind: "error",
      authMode: "adc",
      projectId: "project-b",
      enabled: true,
      isSnapshotCurrent: false,
      isVerified: false,
      verifiedModels: [],
    });
    expect(
      resolveGeminiProviderStatus({
        provider: providerA,
        expectedInstanceId: geminiId,
        configuredInstance: configCleared,
        pendingDraft: draftA,
      }),
    ).toEqual({
      kind: "missing_project",
      authMode: "adc",
      projectId: "",
      enabled: true,
      isSnapshotCurrent: false,
      isVerified: false,
      verifiedModels: [],
    });
    expect(
      resolveGeminiProviderStatus({
        provider: providerA,
        expectedInstanceId: geminiId,
        configuredInstance: configDisabled,
        pendingDraft: draftA,
      }),
    ).toMatchObject({
      kind: "disabled",
      enabled: false,
      isVerified: false,
      verifiedModels: [],
    });
    expect(
      resolveGeminiProviderStatus({
        provider: providerA,
        expectedInstanceId: geminiId,
        configuredInstance: null,
        pendingDraft: draftA,
      }),
    ).toMatchObject({
      kind: "disabled",
      projectId: "",
      enabled: false,
      isVerified: false,
      verifiedModels: [],
    });
    expect(
      resolveGeminiProviderStatus({
        provider: providerA,
        expectedInstanceId: geminiId,
        configuredInstance: {
          driver: ProviderDriverKind.make("openai"),
          enabled: true,
          config: { enabled: true },
        },
        pendingDraft: draftA,
      }),
    ).toMatchObject({
      kind: "error",
      projectId: "",
      enabled: false,
      isVerified: false,
      verifiedModels: [],
    });
    // Even if configuredProjectId/configuredEnabled are passed alongside configuredInstance, saved instance wins.
    expect(
      resolveGeminiProviderStatus({
        provider: providerA,
        expectedInstanceId: geminiId,
        configuredInstance: configB,
        configuredProjectId: "project-a",
        configuredEnabled: true,
      }),
    ).toEqual({
      kind: "verifying",
      authMode: "adc",
      projectId: "project-b",
      enabled: true,
      isSnapshotCurrent: false,
      isVerified: false,
      verifiedModels: [],
    });
  });

  it("validates Google Cloud API key inputs and extracts auth mode defaults safely", () => {
    expect(validateGeminiApiKeyInput("   ")).toEqual({ ok: false, error: "empty" });
    expect(validateGeminiApiKeyInput("short")).toEqual({ ok: false, error: "invalid_format" });
    expect(validateGeminiApiKeyInput("AQ.Ab8RN6L invalid")).toEqual({
      ok: false,
      error: "invalid_format",
    });
    expect(validateGeminiApiKeyInput("https://example.com/key")).toEqual({
      ok: false,
      error: "invalid_format",
    });
    expect(validateGeminiApiKeyInput('{"key":"value"}')).toEqual({
      ok: false,
      error: "invalid_format",
    });
    expect(validateGeminiApiKeyInput("Bearer AQ.Ab8RN6L12345")).toEqual({
      ok: false,
      error: "invalid_format",
    });
    expect(validateGeminiApiKeyInput("  AQ.Ab8RN6L-valid_key.1234  ")).toEqual({
      ok: true,
      apiKey: "AQ.Ab8RN6L-valid_key.1234",
    });

    expect(extractGeminiAuthMode(undefined)).toBe("adc");
    expect(extractGeminiAuthMode({ gcpProjectId: "my-project" })).toBe("adc");
    expect(extractGeminiAuthMode({ authMode: "api-key" })).toBe("api-key");
  });

  it("resolves Gemini API key status, suppresses cross-mode stale snapshots, and classifies errors", () => {
    const geminiId = ProviderInstanceId.make("gemini");
    const apiKeyConfig = {
      driver: ProviderDriverKind.make("gemini"),
      enabled: true,
      config: { enabled: true, authMode: "api-key" },
    };
    const adcConfig = {
      driver: ProviderDriverKind.make("gemini"),
      enabled: true,
      config: { enabled: true, authMode: "adc", gcpProjectId: "project-a" },
    };
    const readyKeyProvider = makeProvider({
      instanceId: geminiId,
      auth: {
        status: "authenticated",
        type: "api-key",
        label: "Google Cloud API key",
        canLogout: true,
      },
      setup: { canAuthenticate: true, canInstall: false },
      models: [
        {
          slug: "gemini-3.5-pro",
          name: "Gemini 3.5 Pro",
          isCustom: false,
          capabilities: null,
        },
      ],
    });
    const staleAdcProvider = makeProvider({
      instanceId: geminiId,
      auth: {
        status: "authenticated",
        type: "adc",
        workspaceId: "project-a",
        canLogout: false,
      },
      models: [
        {
          slug: "gemini-3.1-flash-lite",
          name: "Gemini 3.1 Flash-Lite",
          isCustom: false,
          capabilities: null,
        },
      ],
    });

    expect(
      resolveGeminiProviderStatus({
        provider: readyKeyProvider,
        expectedInstanceId: geminiId,
        configuredInstance: apiKeyConfig,
      }),
    ).toEqual({
      kind: "ready",
      authMode: "api-key",
      projectId: "",
      enabled: true,
      isSnapshotCurrent: true,
      isVerified: true,
      verifiedModels: ["gemini-3.5-pro"],
    });

    // Stale ADC snapshot must never show verified for a saved api-key instance (and vice versa).
    expect(
      resolveGeminiProviderStatus({
        provider: staleAdcProvider,
        expectedInstanceId: geminiId,
        configuredInstance: apiKeyConfig,
      }),
    ).toEqual({
      kind: "verifying",
      authMode: "api-key",
      projectId: "",
      enabled: true,
      isSnapshotCurrent: false,
      isVerified: false,
      verifiedModels: [],
    });
    expect(
      resolveGeminiRefreshStatus({
        provider: staleAdcProvider,
        expectedInstanceId: geminiId,
        configuredInstance: apiKeyConfig,
      }),
    ).toEqual({
      kind: "error",
      authMode: "api-key",
      projectId: "",
      enabled: true,
      isSnapshotCurrent: false,
      isVerified: false,
      verifiedModels: [],
    });
    expect(
      resolveGeminiProviderStatus({
        provider: readyKeyProvider,
        expectedInstanceId: geminiId,
        configuredInstance: adcConfig,
      }),
    ).toEqual({
      kind: "verifying",
      authMode: "adc",
      projectId: "project-a",
      enabled: true,
      isSnapshotCurrent: false,
      isVerified: false,
      verifiedModels: [],
    });

    // Missing, invalid, corrupt, and empty-model API key statuses.
    expect(
      resolveGeminiProviderStatus({
        provider: makeProvider({
          instanceId: geminiId,
          auth: { status: "unauthenticated", type: "api-key", canLogout: false },
          setup: { canAuthenticate: true, canInstall: false },
          models: [],
          message: "Add a Google Cloud API key to use Gemini API.",
        }),
        expectedInstanceId: geminiId,
        configuredInstance: apiKeyConfig,
      }),
    ).toMatchObject({ kind: "missing_api_key", authMode: "api-key", isVerified: false });
    expect(
      resolveGeminiProviderStatus({
        provider: makeProvider({
          instanceId: geminiId,
          auth: { status: "unauthenticated", type: "api-key", canLogout: true },
          setup: { canAuthenticate: true, canInstall: false },
          models: [],
          message: "401 API_KEY_INVALID",
        }),
        expectedInstanceId: geminiId,
        configuredInstance: apiKeyConfig,
      }),
    ).toMatchObject({ kind: "invalid_api_key", authMode: "api-key", isVerified: false });
    expect(
      resolveGeminiProviderStatus({
        provider: makeProvider({
          instanceId: geminiId,
          auth: { status: "unauthenticated", type: "api-key", canLogout: true },
          setup: { canAuthenticate: true, canInstall: false },
          models: [],
          message: "Stored credentials are unreadable",
        }),
        expectedInstanceId: geminiId,
        configuredInstance: apiKeyConfig,
      }),
    ).toMatchObject({ kind: "corrupt_credentials", authMode: "api-key", isVerified: false });
    expect(
      resolveGeminiProviderStatus({
        provider: makeProvider({
          instanceId: geminiId,
          auth: { status: "authenticated", type: "api-key", canLogout: true },
          setup: { canAuthenticate: true, canInstall: false },
          models: [],
        }),
        expectedInstanceId: geminiId,
        configuredInstance: apiKeyConfig,
      }),
    ).toMatchObject({ kind: "no_verified_models", authMode: "api-key", isVerified: false });

    expect(
      geminiProviderStatusMessage("ready", {
        environmentLabel: "Mac Studio",
        authMode: "api-key",
        modelCount: 2,
      }),
    ).toBe("Verified on Mac Studio with a Google Cloud API key (2 models).");
    expect(classifyGeminiAuthError("Unprotected HTTP transport")).toBe("unprotected_transport");
    expect(classifyGeminiAuthError("401 API key not valid")).toBe("key_rejected");
    expect(geminiAuthErrorMessage("key_rejected")).toContain("Vertex AI express");

    // Host-quoted managed CLI guidance and install status formatting.
    expect(
      extractGeminiAdcLoginGuidance({
        driver: ProviderDriverKind.make("gemini"),
        operationId: null,
        phase: "succeeded",
        downloadedBytes: 0,
        totalBytes: null,
        version: "510.0.0",
        installedVersion: "510.0.0",
        executablePath: "C:\\Program Files\\Egress Code\\gcloud.cmd",
        source: "managed",
        canRemove: true,
        message: null,
      }),
    ).toBe(
      "Run & 'C:\\Program Files\\Egress Code\\gcloud.cmd' auth application-default login to sign in with Google Cloud.",
    );
    expect(
      formatGeminiInstallStatus(
        {
          driver: ProviderDriverKind.make("gemini"),
          operationId: "install-op-1",
          phase: "downloading",
          downloadedBytes: 12_500_000,
          totalBytes: 50_000_000,
          version: "510.0.0",
          installedVersion: null,
          executablePath: null,
          source: "managed",
          canRemove: false,
          message: null,
        },
        "Mac Studio",
      ),
    ).toBe("Downloading Google Cloud CLI (12.5 MB of 50.0 MB)...");
  });
});
