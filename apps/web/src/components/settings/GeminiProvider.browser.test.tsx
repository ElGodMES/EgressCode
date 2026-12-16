import {
  DEFAULT_GEMINI_API_BUDGET_SETTINGS,
  DEFAULT_UNIFIED_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderLocalBudgetSnapshot,
  type UnifiedSettings,
} from "@egresscode/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";

const ENV_ID = EnvironmentId.make("env-gemini");
const ENV_ID_2 = EnvironmentId.make("env-gemini-2");
const INSTANCE_ID = ProviderInstanceId.make("gemini_work");
const INSTANCE_ID_2 = ProviderInstanceId.make("gemini_backup");

type UpdateSettingsOptions = {
  readonly onSaved?: () => void;
  readonly onFailed?: () => void;
};

const state = vi.hoisted(() => ({
  settings: null as unknown as UnifiedSettings,
  permissions: {
    refresh: true,
    updateSettings: true,
  },
  refreshCalls: [] as Array<unknown>,
  updateSettingsCalls: [] as Array<unknown>,
  refreshResult: null as unknown as AsyncResult.AsyncResult<
    { readonly providers: ReadonlyArray<ServerProvider> },
    unknown
  >,
  refreshHandler: null as
    | ((
        args: unknown,
      ) => Promise<
        AsyncResult.AsyncResult<{ readonly providers: ReadonlyArray<ServerProvider> }, unknown>
      >)
    | null,
  updateSettingsHandler: null as
    | ((patch: unknown, options?: UpdateSettingsOptions, environmentId?: EnvironmentId) => void)
    | null,
}));

vi.mock(import("../../state/server"), async (importOriginal) => {
  const actual = await importOriginal();
  const makeCommand = (name: "refresh" | "updateSettings") => ({
    __commandName: name,
    permissionAtom: () => Atom.make(state.permissions[name]),
  });
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      refreshProviders: makeCommand("refresh") as never,
      updateSettings: makeCommand("updateSettings") as never,
    },
  };
});

vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: ((command: { readonly __commandName?: string }) => {
    return async (args: unknown) => {
      if (command.__commandName === "refresh") {
        state.refreshCalls.push(args);
        if (state.refreshHandler) {
          return await state.refreshHandler(args);
        }
        return state.refreshResult;
      }
      return AsyncResult.success(undefined);
    };
  }) as never,
}));

vi.mock(import("../../state/environments"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    useEnvironmentProviders: () => new Map(),
  };
});

vi.mock(import("../../hooks/useSettings"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    useEnvironmentSettings: ((
      _environmentId: EnvironmentId,
      selector?: (settings: UnifiedSettings) => unknown,
    ) => (selector ? selector(state.settings) : state.settings)) as never,
    useUpdateEnvironmentSettings: ((environmentId: EnvironmentId) =>
      (patch: unknown, options?: UpdateSettingsOptions): void => {
        state.updateSettingsCalls.push(patch);
        if (state.updateSettingsHandler) {
          state.updateSettingsHandler(patch, options, environmentId);
          return;
        }
        options?.onSaved?.();
      }) as never,
  };
});

import { GeminiBudget } from "../usage/GeminiBudget";
import { GeminiProviderSettings } from "./GeminiProviderSettings";
import { GeminiSetupSection } from "./GeminiSetupSection";

function makeBudget(
  overrides: Partial<ServerProviderLocalBudgetSnapshot> = {},
): ServerProviderLocalBudgetSnapshot {
  return {
    scope: "application",
    periodStartAt: "2026-12-01T00:00:00.000Z",
    periodEndAt: "2027-01-01T00:00:00.000Z",
    anchorDay: 1,
    monthlySpendLimitMicroUsd: 0,
    settledSpendMicroUsd: 0,
    activeReservedMicroUsd: 0,
    unresolvedHoldMicroUsd: 0,
    totalCommittedMicroUsd: 0,
    remainingMicroUsd: 0,
    activeConcurrentRequests: 0,
    maxConcurrentRequests: 1,
    maxOutputTokens: 4_096,
    unresolvedRequestCount: 0,
    blockedByZeroCap: true,
    isLocalEstimateOnly: true,
    ...overrides,
  };
}

function makeGeminiProvider(overrides: Partial<ServerProvider> = {}): ServerProvider {
  return {
    instanceId: INSTANCE_ID,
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

function makeOpenAIProvider(budget: ServerProviderLocalBudgetSnapshot): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("openai"),
    driver: ProviderDriverKind.make("openai"),
    displayName: "OpenAI API",
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated", canLogout: true },
    checkedAt: "2026-12-15T13:00:00.000Z",
    models: [{ slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
    usageLimits: { checkedAt: "2026-12-15T13:00:00.000Z", windows: [], localBudget: budget },
  };
}

function setup() {
  state.permissions = { refresh: true, updateSettings: true };
  state.refreshCalls = [];
  state.updateSettingsCalls = [];
  state.refreshHandler = null;
  state.updateSettingsHandler = null;
  state.settings = {
    ...DEFAULT_UNIFIED_SETTINGS,
    openaiApiBudget: {
      ...DEFAULT_UNIFIED_SETTINGS.openaiApiBudget,
      monthlySpendLimitMicroUsd: 77_000_000,
    },
    geminiApiBudget: { ...DEFAULT_GEMINI_API_BUDGET_SETTINGS },
    providerInstances: {
      [INSTANCE_ID]: {
        driver: ProviderDriverKind.make("gemini"),
        enabled: true,
        config: { enabled: true, gcpProjectId: "my-gcp-project" },
      },
    },
  };
  state.refreshResult = AsyncResult.success({ providers: [makeGeminiProvider()] });
}

describe("Gemini API provider settings & budget", () => {
  it("verifies Vertex AI access via refreshProviders, lists verified models, and supports clearing project ID", async () => {
    setup();
    const onClearProjectId = vi.fn();

    await using screen = await render(
      <GeminiSetupSection
        environmentId={ENV_ID}
        environmentLabel="Studio Mac"
        instanceId={INSTANCE_ID}
        provider={makeGeminiProvider()}
        readOnly={false}
        onClearProjectId={onClearProjectId}
      />,
    );

    expect(screen.container.textContent).toContain("my-gcp-project");
    expect(screen.container.textContent).toContain("gemini-3.1-flash-lite, gemini-3.5-flash");
    expect(screen.container.textContent).toContain("gcloud auth application-default login");

    await screen.getByRole("button", { name: "Test access" }).click();
    expect(state.refreshCalls).toEqual([
      { environmentId: ENV_ID, input: { instanceId: INSTANCE_ID } },
    ]);

    await screen.getByRole("button", { name: "Clear project" }).click();
    expect(onClearProjectId).toHaveBeenCalledTimes(1);
  });

  it("renders independent Gemini budget ignoring OpenAI and persists only geminiApiBudget", async () => {
    setup();
    const geminiBudget = makeBudget({
      monthlySpendLimitMicroUsd: 10_000_000,
      settledSpendMicroUsd: 11_250_000,
      activeReservedMicroUsd: 0,
      unresolvedHoldMicroUsd: 500_000,
      totalCommittedMicroUsd: 11_750_000,
      remainingMicroUsd: 0,
      unresolvedRequestCount: 1,
      blockedByZeroCap: false,
    });
    const openAiBudget = makeBudget({
      monthlySpendLimitMicroUsd: 77_000_000,
      settledSpendMicroUsd: 20_000_000,
      remainingMicroUsd: 57_000_000,
      blockedByZeroCap: false,
    });
    const providers = [
      makeOpenAIProvider(openAiBudget),
      makeGeminiProvider({
        instanceId: ProviderInstanceId.make("gemini_a"),
        usageLimits: {
          checkedAt: "2026-12-15T11:00:00.000Z",
          windows: [],
          localBudget: geminiBudget,
        },
      }),
      makeGeminiProvider({
        instanceId: ProviderInstanceId.make("gemini_b"),
        usageLimits: {
          checkedAt: "2026-12-15T12:00:00.000Z",
          windows: [],
          localBudget: geminiBudget,
        },
      }),
    ];

    await using screen = await render(
      <div style={{ width: 360 }}>
        <GeminiProviderSettings
          environmentId={ENV_ID}
          environmentLabel="Local Machine"
          providers={providers}
        />
      </div>,
    );

    expect(screen.container.querySelectorAll("[data-testid='gemini-local-budget']")).toHaveLength(
      1,
    );
    expect(screen.container.textContent).toContain("Over cap by $1.75");
    expect(screen.container.textContent).toContain("$11.25");
    expect(screen.container.textContent).not.toContain("$57.00");
    expect(screen.container.textContent).toContain("UTC");

    const limitInput = page.getByLabelText("Monthly spend limit (USD)");
    await userEvent.clear(limitInput);
    await userEvent.type(limitInput, "18.25");
    await screen.getByRole("button", { name: "Save budget" }).click();

    expect(state.updateSettingsCalls).toEqual([
      {
        geminiApiBudget: {
          monthlySpendLimitMicroUsd: 18_250_000,
          billingPeriodAnchorDay: 1,
          maxConcurrentRequests: 1,
          maxOutputTokens: 4_096,
        },
      },
    ]);

    await using zeroCap = await render(
      <GeminiBudget
        localBudget={makeBudget({
          monthlySpendLimitMicroUsd: 0,
          blockedByZeroCap: true,
        })}
      />,
    );
    expect(zeroCap.container.textContent).toContain("$0 cap blocks generation");
  });

  it("blocks Gemini budget edits when settings permission is absent", async () => {
    setup();
    state.permissions.updateSettings = false;

    await using screen = await render(
      <GeminiProviderSettings
        environmentId={ENV_ID}
        environmentLabel="Local Machine"
        providers={[makeGeminiProvider()]}
      />,
    );

    await expect.element(screen.getByRole("button", { name: "Save budget" })).toBeDisabled();
    expect(state.updateSettingsCalls).toEqual([]);
  });

  it("waits for onSaved/onFailed on delayed void persistence including $0 cap rejection and scopes by environment", async () => {
    setup();
    state.settings = {
      ...state.settings,
      geminiApiBudget: {
        ...DEFAULT_GEMINI_API_BUDGET_SETTINGS,
        monthlySpendLimitMicroUsd: 15_000_000,
      },
    };
    const pendingCallbacks: Array<UpdateSettingsOptions | undefined> = [];
    state.updateSettingsHandler = (_patch, options) => {
      pendingCallbacks.push(options);
    };

    await using screen = await render(
      <GeminiProviderSettings
        environmentId={ENV_ID}
        environmentLabel="Local Machine"
        providers={[makeGeminiProvider()]}
      />,
    );

    const limitInput = page.getByLabelText("Monthly spend limit (USD)");
    await userEvent.clear(limitInput);
    await userEvent.type(limitInput, "0");
    await screen.getByRole("button", { name: "Save budget" }).click();

    expect(pendingCallbacks).toHaveLength(1);
    await expect.element(screen.getByRole("button", { name: "Saving..." })).toBeDisabled();
    expect(screen.container.textContent).not.toContain("Saved Gemini API budget settings.");

    pendingCallbacks[0]?.onFailed?.();
    await expect
      .element(screen.getByRole("alert"))
      .toHaveTextContent("Could not save Gemini API budget settings.");
    expect(screen.container.textContent).not.toContain("Saved Gemini API budget settings.");
    await expect.element(screen.getByRole("button", { name: "Save budget" })).toBeEnabled();

    await screen.getByRole("button", { name: "Save budget" }).click();
    expect(pendingCallbacks).toHaveLength(2);
    await expect.element(screen.getByRole("button", { name: "Saving..." })).toBeDisabled();
    expect(screen.container.textContent).not.toContain("Saved Gemini API budget settings.");

    pendingCallbacks[1]?.onSaved?.();
    await expect
      .element(screen.getByRole("status"))
      .toHaveTextContent("Saved Gemini API budget settings.");
    await expect.element(screen.getByRole("button", { name: "Save budget" })).toBeEnabled();

    await screen.getByRole("button", { name: "Save budget" }).click();
    expect(pendingCallbacks).toHaveLength(3);
    await expect.element(screen.getByRole("button", { name: "Saving..." })).toBeDisabled();

    await screen.rerender(
      <GeminiProviderSettings
        environmentId={ENV_ID_2}
        environmentLabel="Remote Mac"
        providers={[makeGeminiProvider()]}
      />,
    );
    await expect.element(screen.getByRole("button", { name: "Save budget" })).toBeEnabled();

    pendingCallbacks[2]?.onSaved?.();
    await Promise.resolve();
    expect(screen.container.textContent).not.toContain("Saved Gemini API budget settings.");
  });

  it("clears verification feedback on project/instance/environment/enabled changes and ignores obsolete pending refreshes", async () => {
    setup();
    const otherProject = "other-gcp-project";
    const providerA = makeGeminiProvider();
    state.refreshResult = AsyncResult.success({ providers: [providerA] });

    await using screen = await render(
      <GeminiSetupSection
        environmentId={ENV_ID}
        environmentLabel="Studio Mac"
        instanceId={INSTANCE_ID}
        provider={providerA}
        readOnly={false}
      />,
    );

    await screen.getByRole("button", { name: "Test access" }).click();
    await expect
      .element(screen.getByRole("status"))
      .toHaveTextContent("Verified on Studio Mac for project my-gcp-project (2 models).");

    state.settings = {
      ...state.settings,
      providerInstances: {
        ...state.settings.providerInstances,
        [INSTANCE_ID]: {
          driver: ProviderDriverKind.make("gemini"),
          enabled: true,
          config: { enabled: true, gcpProjectId: otherProject },
        },
      },
    };
    const providerOtherProject = makeGeminiProvider({
      auth: {
        ...providerA.auth,
        workspaceId: otherProject,
      },
    });
    await screen.rerender(
      <GeminiSetupSection
        environmentId={ENV_ID}
        environmentLabel="Studio Mac"
        instanceId={INSTANCE_ID}
        provider={providerOtherProject}
        readOnly={false}
      />,
    );
    expect(screen.container.querySelector("[role='status']")).toBeNull();

    state.refreshResult = AsyncResult.success({ providers: [providerOtherProject] });
    await screen.getByRole("button", { name: "Test access" }).click();
    await expect
      .element(screen.getByRole("status"))
      .toHaveTextContent(`Verified on Studio Mac for project ${otherProject} (2 models).`);

    await screen.rerender(
      <GeminiSetupSection
        environmentId={ENV_ID}
        environmentLabel="Studio Mac"
        instanceId={INSTANCE_ID}
        provider={makeGeminiProvider({ enabled: false })}
        readOnly={false}
      />,
    );
    expect(screen.container.querySelector("[role='status']")).toBeNull();

    state.settings = {
      ...state.settings,
      providerInstances: {
        ...state.settings.providerInstances,
        [INSTANCE_ID_2]: {
          driver: ProviderDriverKind.make("gemini"),
          enabled: true,
          config: { enabled: true, gcpProjectId: otherProject },
        },
      },
    };
    await screen.rerender(
      <GeminiSetupSection
        environmentId={ENV_ID}
        environmentLabel="Studio Mac"
        instanceId={INSTANCE_ID}
        provider={providerOtherProject}
        readOnly={false}
      />,
    );
    await screen.getByRole("button", { name: "Test access" }).click();
    await expect.element(screen.getByRole("status")).toBeVisible();

    await screen.rerender(
      <GeminiSetupSection
        environmentId={ENV_ID}
        environmentLabel="Studio Mac"
        instanceId={INSTANCE_ID_2}
        provider={makeGeminiProvider({
          instanceId: INSTANCE_ID_2,
          auth: { ...providerA.auth, workspaceId: otherProject },
        })}
        readOnly={false}
      />,
    );
    expect(screen.container.querySelector("[role='status']")).toBeNull();

    state.refreshResult = AsyncResult.success({
      providers: [
        makeGeminiProvider({
          instanceId: INSTANCE_ID_2,
          auth: { ...providerA.auth, workspaceId: otherProject },
        }),
      ],
    });
    await screen.getByRole("button", { name: "Test access" }).click();
    await expect.element(screen.getByRole("status")).toBeVisible();

    await screen.rerender(
      <GeminiSetupSection
        environmentId={ENV_ID_2}
        environmentLabel="Remote Mac"
        instanceId={INSTANCE_ID_2}
        provider={makeGeminiProvider({
          instanceId: INSTANCE_ID_2,
          auth: { ...providerA.auth, workspaceId: otherProject },
        })}
        readOnly={false}
      />,
    );
    expect(screen.container.querySelector("[role='status']")).toBeNull();

    let resolvePendingRefresh!: (
      value: AsyncResult.AsyncResult<
        { readonly providers: ReadonlyArray<ServerProvider> },
        unknown
      >,
    ) => void;
    state.refreshHandler = () =>
      new Promise((resolve) => {
        resolvePendingRefresh = resolve;
      });

    await screen.getByRole("button", { name: "Test access" }).click();
    await expect.element(screen.getByRole("button", { name: "Testing..." })).toBeDisabled();

    await screen.rerender(
      <GeminiSetupSection
        environmentId={ENV_ID_2}
        environmentLabel="Remote Mac"
        instanceId={INSTANCE_ID_2}
        provider={makeGeminiProvider({
          instanceId: INSTANCE_ID_2,
          enabled: false,
          auth: { ...providerA.auth, workspaceId: otherProject },
        })}
        readOnly={false}
      />,
    );

    resolvePendingRefresh(
      AsyncResult.success({
        providers: [
          makeGeminiProvider({
            instanceId: INSTANCE_ID_2,
            auth: { ...providerA.auth, workspaceId: otherProject },
          }),
        ],
      }),
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(screen.container.querySelector("[role='status']")).toBeNull();
  });

  it("suppresses stale verified status and models across separate settings/provider updates and stale refreshes", async () => {
    setup();
    const projectA = "my-gcp-project";
    const projectB = "other-gcp-project";
    const providerA = makeGeminiProvider({
      auth: {
        status: "authenticated",
        type: "adc",
        label: `Vertex AI (${projectA})`,
        workspaceId: projectA,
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
    const providerB = makeGeminiProvider({
      auth: {
        status: "authenticated",
        type: "adc",
        label: `Vertex AI (${projectB})`,
        workspaceId: projectB,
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

    await using screen = await render(
      <GeminiSetupSection
        environmentId={ENV_ID}
        environmentLabel="Studio Mac"
        instanceId={INSTANCE_ID}
        provider={providerA}
        readOnly={false}
        onClearProjectId={vi.fn()}
      />,
    );

    expect(screen.container.textContent).toContain(
      `Verified on Studio Mac for project ${projectA} (1 model).`,
    );
    expect(screen.container.textContent).toContain("gemini-3.1-flash-lite");

    // Direction 1: settings change to project B while provider snapshot is still stale A.
    state.settings = {
      ...state.settings,
      providerInstances: {
        ...state.settings.providerInstances,
        [INSTANCE_ID]: {
          driver: ProviderDriverKind.make("gemini"),
          enabled: true,
          config: { enabled: true, gcpProjectId: projectB },
        },
      },
    };
    await screen.rerender(
      <GeminiSetupSection
        environmentId={ENV_ID}
        environmentLabel="Studio Mac"
        instanceId={INSTANCE_ID}
        provider={providerA}
        readOnly={false}
        onClearProjectId={vi.fn()}
      />,
    );

    expect(screen.container.textContent).not.toContain("Verified on Studio Mac");
    expect(screen.container.textContent).not.toContain("gemini-3.1-flash-lite");
    expect(screen.container.textContent).toContain("Verifying global Vertex AI access");

    // A refresh returning stale provider A must not publish verified status for B.
    state.refreshResult = AsyncResult.success({ providers: [providerA] });
    await screen.getByRole("button", { name: "Test access" }).click();
    expect(screen.container.querySelector("[role='status']")).toBeNull();
    await expect.element(screen.getByRole("alert")).toBeVisible();
    expect(screen.container.textContent).not.toContain("Verified on Studio Mac");
    expect(screen.container.textContent).not.toContain("gemini-3.1-flash-lite");

    // Fresh provider B arrives separately -> now verified for B with B's models only.
    await screen.rerender(
      <GeminiSetupSection
        environmentId={ENV_ID}
        environmentLabel="Studio Mac"
        instanceId={INSTANCE_ID}
        provider={providerB}
        readOnly={false}
        onClearProjectId={vi.fn()}
      />,
    );

    expect(screen.container.textContent).toContain(
      `Verified on Studio Mac for project ${projectB} (1 model).`,
    );
    expect(screen.container.textContent).toContain("gemini-3.5-pro");
    expect(screen.container.textContent).not.toContain("gemini-3.1-flash-lite");
    expect(screen.container.querySelector("[role='alert']")).toBeNull();

    // Verify Test access publishes status for B, then Direction 2 (provider A arriving before settings A) clears it.
    state.refreshResult = AsyncResult.success({ providers: [providerB] });
    await screen.getByRole("button", { name: "Test access" }).click();
    await expect
      .element(screen.getByRole("status"))
      .toHaveTextContent(`Verified on Studio Mac for project ${projectB} (1 model).`);

    // Direction 2: fresh provider A arrives BEFORE settings switch back to A.
    await screen.rerender(
      <GeminiSetupSection
        environmentId={ENV_ID}
        environmentLabel="Studio Mac"
        instanceId={INSTANCE_ID}
        provider={providerA}
        readOnly={false}
        onClearProjectId={vi.fn()}
      />,
    );
    expect(screen.container.querySelector("[role='status']")).toBeNull();
    expect(screen.container.textContent).not.toContain("Verified on Studio Mac");
    expect(screen.container.textContent).not.toContain("gemini-3.1-flash-lite");

    // Settings switch to A separately -> now matches provider A.
    state.settings = {
      ...state.settings,
      providerInstances: {
        ...state.settings.providerInstances,
        [INSTANCE_ID]: {
          driver: ProviderDriverKind.make("gemini"),
          enabled: true,
          config: { enabled: true, gcpProjectId: projectA },
        },
      },
    };
    await screen.rerender(
      <GeminiSetupSection
        environmentId={ENV_ID}
        environmentLabel="Studio Mac"
        instanceId={INSTANCE_ID}
        provider={providerA}
        readOnly={false}
        onClearProjectId={vi.fn()}
      />,
    );
    expect(screen.container.textContent).toContain(
      `Verified on Studio Mac for project ${projectA} (1 model).`,
    );
    expect(screen.container.textContent).toContain("gemini-3.1-flash-lite");

    // Config cleared while provider A is still stale authenticated -> missing_project, no models, no Clear button.
    state.settings = {
      ...state.settings,
      providerInstances: {
        ...state.settings.providerInstances,
        [INSTANCE_ID]: {
          driver: ProviderDriverKind.make("gemini"),
          enabled: true,
          config: { enabled: true },
        },
      },
    };
    await screen.rerender(
      <GeminiSetupSection
        environmentId={ENV_ID}
        environmentLabel="Studio Mac"
        instanceId={INSTANCE_ID}
        provider={providerA}
        readOnly={false}
        onClearProjectId={vi.fn()}
      />,
    );
    expect(screen.container.textContent).toContain("Set a Google Cloud project ID");
    expect(screen.container.textContent).not.toContain("Verified on Studio Mac");
    expect(screen.container.textContent).not.toContain("gemini-3.1-flash-lite");
    expect(screen.container.querySelector("button")?.textContent).not.toBe("Clear project");

    // Settings disabled while provider A is still stale enabled -> disabled, Test access disabled, no models.
    state.settings = {
      ...state.settings,
      providerInstances: {
        ...state.settings.providerInstances,
        [INSTANCE_ID]: {
          driver: ProviderDriverKind.make("gemini"),
          enabled: false,
          config: { enabled: false, gcpProjectId: projectA },
        },
      },
    };
    await screen.rerender(
      <GeminiSetupSection
        environmentId={ENV_ID}
        environmentLabel="Studio Mac"
        instanceId={INSTANCE_ID}
        provider={providerA}
        readOnly={false}
        onClearProjectId={vi.fn()}
      />,
    );
    expect(screen.container.textContent).toContain("Disabled.");
    expect(screen.container.textContent).not.toContain("gemini-3.1-flash-lite");
    await expect.element(screen.getByRole("button", { name: "Test access" })).toBeDisabled();

    // Missing workspaceId on authenticated snapshot must also suppress verified state and models.
    state.settings = {
      ...state.settings,
      providerInstances: {
        ...state.settings.providerInstances,
        [INSTANCE_ID]: {
          driver: ProviderDriverKind.make("gemini"),
          enabled: true,
          config: { enabled: true, gcpProjectId: projectA },
        },
      },
    };
    await screen.rerender(
      <GeminiSetupSection
        environmentId={ENV_ID}
        environmentLabel="Studio Mac"
        instanceId={INSTANCE_ID}
        provider={makeGeminiProvider({
          auth: { status: "authenticated", canLogout: false },
          models: providerA.models,
        })}
        readOnly={false}
        onClearProjectId={vi.fn()}
      />,
    );
    expect(screen.container.textContent).not.toContain("Verified on Studio Mac");
    expect(screen.container.textContent).not.toContain("gemini-3.1-flash-lite");
  });
});
