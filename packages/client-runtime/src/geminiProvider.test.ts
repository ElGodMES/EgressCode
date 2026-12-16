import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderLocalBudgetSnapshot,
} from "@egresscode/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  classifyGeminiProviderStatus,
  extractGeminiProjectId,
  geminiBudgetNotices,
  geminiProviderStatusMessage,
  planGeminiAccountSave,
  resolveGeminiProviderStatus,
  resolveGeminiRefreshStatus,
  selectEnvironmentGeminiLocalBudget,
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
    const created = planGeminiAccountSave({
      providerInstances: {},
      policy: null,
      instanceId: null,
      draft: { name: "Gemini API", gcpProjectId: "my-gcp-project", enabled: false },
    });
    expect("mutation" in created && created.mutation).toEqual({
      operation: "create",
      instanceId: ProviderInstanceId.make("gemini"),
      instance: {
        driver: ProviderDriverKind.make("gemini"),
        enabled: false,
        displayName: "Gemini API",
        config: { enabled: false, gcpProjectId: "my-gcp-project" },
      },
    });

    const cleared = planGeminiAccountSave({
      providerInstances: {
        [ProviderInstanceId.make("gemini")]: {
          driver: ProviderDriverKind.make("gemini"),
          enabled: true,
          displayName: "Gemini Work",
          config: { enabled: true, gcpProjectId: "my-gcp-project" },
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
        config: { enabled: true },
      },
    });

    const invalid = planGeminiAccountSave({
      providerInstances: {},
      policy: null,
      instanceId: null,
      draft: { name: "Gemini API", gcpProjectId: "BAD_PROJECT", enabled: false },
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
      projectId: "project-b",
      enabled: true,
      isSnapshotCurrent: false,
      isVerified: false,
      verifiedModels: [],
    });
  });
});
