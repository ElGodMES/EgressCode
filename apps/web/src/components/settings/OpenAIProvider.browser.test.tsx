import {
  DEFAULT_OPENAI_API_BUDGET_SETTINGS,
  DEFAULT_UNIFIED_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderAuthState,
  type ServerProvider,
  type ServerProviderLocalBudgetSnapshot,
  type UnifiedSettings,
} from "@egresscode/contracts";
import {
  BearerConnectionProfile,
  BearerConnectionTarget,
  PrimaryConnectionTarget,
  RelayConnectionTarget,
  SshConnectionTarget,
  type ConnectionCatalogEntry,
  type ConnectionTarget,
  type PreparedConnection,
} from "@egresscode/client-runtime/connection";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";

const ENV_ID = EnvironmentId.make("env-openai");
const INSTANCE_ID = ProviderInstanceId.make("openai_work");

const state = vi.hoisted(() => ({
  authState: {
    instanceId: "openai_work" as ProviderInstanceId,
    phase: "idle",
    flowId: null,
    authorizationUrl: null,
    expiresAt: null,
    message: null,
  } as ProviderAuthState,
  entry: null as ConnectionCatalogEntry | null,
  connectionPhase: "connected" as "connected" | "offline",
  prepared: null as PreparedConnection | null,
  settings: null as unknown as UnifiedSettings,
  permissions: {
    start: true,
    respond: true,
    cancel: true,
    logout: true,
    refresh: true,
    updateSettings: true,
  },
  confirmResult: true,
  confirmDeferred: null as PromiseWithResolvers<boolean> | null,
  startCalls: [] as Array<unknown>,
  respondCalls: [] as Array<unknown>,
  cancelCalls: [] as Array<unknown>,
  logoutCalls: [] as Array<unknown>,
  refreshCalls: [] as Array<unknown>,
  updateSettingsCalls: [] as Array<unknown>,
  confirmCalls: [] as Array<string>,
  respondResult: null as unknown as AsyncResult.AsyncResult<unknown, unknown>,
  refreshResult: null as unknown as AsyncResult.AsyncResult<
    { readonly providers: ReadonlyArray<ServerProvider> },
    unknown
  >,
  respondDeferred: null as PromiseWithResolvers<AsyncResult.AsyncResult<unknown, unknown>> | null,
}));

vi.mock(import("../../state/server"), async (importOriginal) => {
  const actual = await importOriginal();
  const makeCommand = (
    name: "start" | "respond" | "cancel" | "logout" | "refresh" | "updateSettings",
  ) => ({
    __commandName: name,
    permissionAtom: () => Atom.make(state.permissions[name]),
  });
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      providerAuthState: () => Atom.make(AsyncResult.success(state.authState)),
      startProviderAuth: makeCommand("start") as never,
      respondProviderAuth: makeCommand("respond") as never,
      completeProviderAuth: makeCommand("respond") as never,
      cancelProviderAuth: makeCommand("cancel") as never,
      logoutProviderAuth: makeCommand("logout") as never,
      refreshProviders: makeCommand("refresh") as never,
      updateSettings: makeCommand("updateSettings") as never,
    },
  };
});

vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: ((command: { readonly __commandName?: string }) => {
    return async (args: unknown) => {
      switch (command.__commandName) {
        case "start":
          state.startCalls.push(args);
          return AsyncResult.success(undefined);
        case "respond":
          state.respondCalls.push(args);
          if (state.respondDeferred) return state.respondDeferred.promise;
          return state.respondResult;
        case "cancel":
          state.cancelCalls.push(args);
          return AsyncResult.success(undefined);
        case "logout":
          state.logoutCalls.push(args);
          return AsyncResult.success(undefined);
        case "refresh":
          state.refreshCalls.push(args);
          return state.refreshResult;
        default:
          return AsyncResult.success(undefined);
      }
    };
  }) as never,
}));

vi.mock(import("../../state/presentation"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    useEnvironmentPresentation: (() => ({
      presentation: state.entry
        ? {
            entry: state.entry,
            connection: { phase: state.connectionPhase, error: null, traceId: null },
            serverConfig: null,
            refusedRouteIds: [],
          }
        : null,
    })) as never,
  };
});

vi.mock(import("../../state/session"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    usePreparedConnection: (() => Option.fromNullishOr(state.prepared)) as never,
    readPreparedConnection: (() => state.prepared) as never,
  };
});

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
      _envId: EnvironmentId,
      selector?: (settings: UnifiedSettings) => unknown,
    ) => (selector ? selector(state.settings) : state.settings)) as never,
    useUpdateEnvironmentSettings: (() => async (patch: unknown) => {
      state.updateSettingsCalls.push(patch);
    }) as never,
  };
});

vi.mock(import("../../localApi"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    ensureLocalApi: () => ({
      ...actual.ensureLocalApi(),
      dialogs: {
        ...actual.ensureLocalApi().dialogs,
        confirm: async (message: string) => {
          state.confirmCalls.push(message);
          if (state.confirmDeferred) return state.confirmDeferred.promise;
          return state.confirmResult;
        },
      },
    }),
  };
});

import { OpenAIBudget } from "../usage/OpenAIBudget";
import { OpenAIProviderSettings } from "./OpenAIProviderSettings";
import { ProviderAuthenticationSection } from "./ProviderAuthenticationSection";

function makeAuthState(overrides: Partial<ProviderAuthState> = {}): ProviderAuthState {
  return {
    instanceId: INSTANCE_ID,
    phase: "idle",
    flowId: null,
    authorizationUrl: null,
    expiresAt: null,
    message: null,
    ...overrides,
  };
}

function makePrepared(
  target: ConnectionTarget,
  httpBaseUrl: string,
  socketUrl: string,
): PreparedConnection {
  return {
    environmentId: target.environmentId,
    label: target.label,
    httpBaseUrl,
    socketUrl,
    httpAuthorization: null,
    target,
  };
}

function makeLocalEntry(): ConnectionCatalogEntry {
  return {
    target: new PrimaryConnectionTarget({
      environmentId: ENV_ID,
      label: "Local Machine",
      httpBaseUrl: "http://127.0.0.1:3773",
      wsBaseUrl: "ws://127.0.0.1:3773",
    }),
    profile: Option.none(),
    enabled: true,
  };
}

function makeUnprotectedRemoteEntry(): ConnectionCatalogEntry {
  return {
    target: new BearerConnectionTarget({
      environmentId: ENV_ID,
      label: "Plain LAN Host",
      connectionId: "conn-lan",
    }),
    profile: Option.some(
      new BearerConnectionProfile({
        connectionId: "conn-lan",
        environmentId: ENV_ID,
        label: "Plain LAN Host",
        httpBaseUrl: "http://192.168.1.55:3773",
        wsBaseUrl: "ws://192.168.1.55:3773",
      }),
    ),
    enabled: true,
  };
}

function makeHttpsTarget(connectionId = "conn-https"): BearerConnectionTarget {
  return new BearerConnectionTarget({
    environmentId: ENV_ID,
    label: "HTTPS Host",
    connectionId,
  });
}

function makeHttpsProfile(connectionId = "conn-https"): Option.Option<BearerConnectionProfile> {
  return Option.some(
    new BearerConnectionProfile({
      connectionId,
      environmentId: ENV_ID,
      label: "HTTPS Host",
      httpBaseUrl: "https://secure.example.test",
      wsBaseUrl: "wss://secure.example.test",
    }),
  );
}

function makeLanTarget(connectionId = "conn-lan"): BearerConnectionTarget {
  return new BearerConnectionTarget({
    environmentId: ENV_ID,
    label: "Plain LAN Host",
    connectionId,
  });
}

function makeLanProfile(connectionId = "conn-lan"): Option.Option<BearerConnectionProfile> {
  return Option.some(
    new BearerConnectionProfile({
      connectionId,
      environmentId: ENV_ID,
      label: "Plain LAN Host",
      httpBaseUrl: "http://192.168.1.55:3773",
      wsBaseUrl: "ws://192.168.1.55:3773",
    }),
  );
}

function makeOpenAIProvider(overrides: Partial<ServerProvider> = {}): ServerProvider {
  return {
    instanceId: INSTANCE_ID,
    driver: ProviderDriverKind.make("openai"),
    displayName: "OpenAI Work",
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "unauthenticated", canLogout: false },
    setup: { canAuthenticate: true, canInstall: false },
    checkedAt: "2026-12-15T12:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

function makeBudget(
  overrides: Partial<ServerProviderLocalBudgetSnapshot> = {},
): ServerProviderLocalBudgetSnapshot {
  return {
    scope: "application",
    periodStartAt: "2026-12-01T00:00:00.000Z",
    periodEndAt: "2027-01-01T00:00:00.000Z",
    anchorDay: 1,
    monthlySpendLimitMicroUsd: 25_000_000,
    settledSpendMicroUsd: 4_500_000,
    activeReservedMicroUsd: 1_000_000,
    unresolvedHoldMicroUsd: 250_000,
    totalCommittedMicroUsd: 5_750_000,
    remainingMicroUsd: 19_250_000,
    activeConcurrentRequests: 1,
    maxConcurrentRequests: 2,
    maxOutputTokens: 4_096,
    unresolvedRequestCount: 1,
    blockedByZeroCap: false,
    isLocalEstimateOnly: true,
    ...overrides,
  };
}

function setup() {
  state.authState = makeAuthState();
  const localEntry = makeLocalEntry();
  state.entry = localEntry;
  state.connectionPhase = "connected";
  state.prepared = makePrepared(
    localEntry.target,
    "http://127.0.0.1:3773",
    "ws://127.0.0.1:3773/ws",
  );
  state.settings = {
    ...DEFAULT_UNIFIED_SETTINGS,
    openaiApiBudget: { ...DEFAULT_OPENAI_API_BUDGET_SETTINGS },
    providerInstances: {
      [INSTANCE_ID]: {
        driver: ProviderDriverKind.make("openai"),
        enabled: true,
        config: { enabled: true, organizationId: "org-team", projectId: "proj_prod" },
      },
    },
  };
  state.permissions = {
    start: true,
    respond: true,
    cancel: true,
    logout: true,
    refresh: true,
    updateSettings: true,
  };
  state.confirmResult = true;
  state.confirmDeferred = null;
  state.startCalls = [];
  state.respondCalls = [];
  state.cancelCalls = [];
  state.logoutCalls = [];
  state.refreshCalls = [];
  state.updateSettingsCalls = [];
  state.confirmCalls = [];
  state.respondResult = AsyncResult.success(undefined);
  state.refreshResult = AsyncResult.success({ providers: [] });
  state.respondDeferred = null;
}

describe("OpenAI provider web UI", () => {
  it("submits API key via uncontrolled password input, clears synchronously on submit and rejection, and never leaks sentinel", async () => {
    setup();
    const sentinel = "sk-sentinel-web-never-leak-42";
    state.authState = makeAuthState({
      flowId: "flow-1",
      phase: "waiting",
      interaction: {
        id: "int-1",
        type: "credentials",
        fields: [{ name: "apiKey", label: "API key", secret: true }],
      },
    });
    state.respondResult = AsyncResult.fail(new Error(`401 rejected ${sentinel}`));

    await using screen = await render(
      <ProviderAuthenticationSection
        environmentId={ENV_ID}
        environmentLabel="Local Machine"
        instanceId={INSTANCE_ID}
        provider={makeOpenAIProvider()}
        readOnly={false}
      />,
    );

    expect(screen.container.textContent).toContain("Local Machine (org-team / proj_prod)");
    const input = screen.container.querySelector<HTMLInputElement>("input[type='password']")!;
    expect(input).not.toBeNull();
    expect(input.autocomplete).toBe("off");

    await userEvent.type(input, `${sentinel}{Enter}`);

    expect(input.value).toBe("");
    expect(state.respondCalls).toEqual([
      {
        environmentId: ENV_ID,
        input: {
          instanceId: INSTANCE_ID,
          flowId: "flow-1",
          interactionId: "int-1",
          response: { type: "credentials", values: { apiKey: sentinel } },
        },
      },
    ]);

    await vi.waitFor(() => {
      const alert = screen.container.querySelector("[role='alert']");
      expect(alert?.textContent).toContain("OpenAI rejected the API key");
      expect(screen.container.textContent).not.toContain(sentinel);
    });
  });

  it("clears invalid submissions synchronously and supports Escape cancel", async () => {
    setup();
    const badSentinel = "sk-sentinel-bad space-99";
    state.authState = makeAuthState({
      flowId: "flow-2",
      phase: "waiting",
      interaction: {
        id: "int-2",
        type: "credentials",
        fields: [{ name: "apiKey", label: "API key", secret: true }],
      },
    });

    await using screen = await render(
      <ProviderAuthenticationSection
        environmentId={ENV_ID}
        environmentLabel="Local Machine"
        instanceId={INSTANCE_ID}
        provider={makeOpenAIProvider()}
        readOnly={false}
      />,
    );

    const input = screen.container.querySelector<HTMLInputElement>("input[type='password']")!;
    await userEvent.type(input, `${badSentinel}{Enter}`);

    expect(input.value).toBe("");
    expect(state.respondCalls).toHaveLength(0);
    expect(screen.container.querySelector("[role='alert']")?.textContent).toContain("1,024");
    expect(screen.container.textContent).not.toContain(badSentinel);

    await userEvent.type(input, "sk-escape-clear");
    await userEvent.keyboard("{Escape}");
    expect(input.value).toBe("");
    expect(state.cancelCalls).toEqual([
      { environmentId: ENV_ID, input: { instanceId: INSTANCE_ID, flowId: "flow-2" } },
    ]);
  });

  it("blocks key submission over unprotected remote HTTP and enforces permission revocation", async () => {
    setup();
    const plainEntry = makeUnprotectedRemoteEntry();
    state.entry = plainEntry;
    state.prepared = makePrepared(
      plainEntry.target,
      "http://192.168.1.55:3773",
      "ws://192.168.1.55:3773/ws",
    );
    state.authState = makeAuthState({
      flowId: "flow-3",
      phase: "waiting",
      interaction: {
        id: "int-3",
        type: "credentials",
        fields: [{ name: "apiKey", label: "API key", secret: true }],
      },
    });

    await using screen = await render(
      <ProviderAuthenticationSection
        environmentId={ENV_ID}
        environmentLabel="Plain LAN Host"
        instanceId={INSTANCE_ID}
        provider={makeOpenAIProvider()}
        readOnly={false}
      />,
    );

    expect(screen.container.querySelector("input[type='password']")).toBeNull();
    expect(screen.container.querySelector("[role='alert']")?.textContent).toContain(
      "HTTPS, SSH, relay, or localhost",
    );

    const localEntry = makeLocalEntry();
    state.entry = localEntry;
    state.prepared = makePrepared(
      localEntry.target,
      "http://127.0.0.1:3773",
      "ws://127.0.0.1:3773/ws",
    );
    state.permissions = {
      start: false,
      respond: false,
      cancel: false,
      logout: false,
      refresh: false,
      updateSettings: false,
    };
    state.authState = makeAuthState();

    await using revoked = await render(
      <ProviderAuthenticationSection
        environmentId={ENV_ID}
        environmentLabel="Local Machine"
        instanceId={INSTANCE_ID}
        provider={makeOpenAIProvider({ auth: { status: "authenticated", canLogout: true } })}
        readOnly={false}
      />,
    );

    const changeButton = revoked.getByRole("button", { name: "Change API key" });
    await expect.element(changeButton).toBeDisabled();
    expect(revoked.container.textContent).not.toContain("Remove key");
  });

  it("blocks insecure active alternate behind HTTPS primary, allows protected active alternates behind plain primary, and blocks disconnect or mid-entry failover", async () => {
    setup();
    const httpsTarget = makeHttpsTarget();
    const lanTarget = makeLanTarget();
    const relayTarget = new RelayConnectionTarget({ environmentId: ENV_ID, label: "Relay" });
    const sshTarget = new SshConnectionTarget({
      environmentId: ENV_ID,
      label: "SSH",
      connectionId: "conn-ssh",
    });

    // 1. Permissive primary (HTTPS) with insecure active alternate (plain LAN) -> blocked.
    state.entry = {
      target: httpsTarget,
      profile: makeHttpsProfile(),
      alternateRoutes: [{ target: lanTarget, profile: makeLanProfile() }],
      enabled: true,
    };
    state.prepared = makePrepared(
      lanTarget,
      "http://192.168.1.55:3773",
      "ws://192.168.1.55:3773/ws",
    );
    state.authState = makeAuthState({
      flowId: "flow-alt-block",
      phase: "waiting",
      interaction: {
        id: "int-alt-block",
        type: "credentials",
        fields: [{ name: "apiKey", label: "API key", secret: true }],
      },
    });

    await using insecureAlternate = await render(
      <ProviderAuthenticationSection
        environmentId={ENV_ID}
        environmentLabel="HTTPS Host"
        instanceId={INSTANCE_ID}
        provider={makeOpenAIProvider()}
        readOnly={false}
      />,
    );
    expect(insecureAlternate.container.querySelector("input[type='password']")).toBeNull();
    expect(insecureAlternate.container.querySelector("[role='alert']")?.textContent).toContain(
      "HTTPS, SSH, relay, or localhost",
    );
    expect(state.respondCalls).toHaveLength(0);

    // 2. Disconnected even with HTTPS primary -> blocked.
    state.connectionPhase = "offline";
    state.prepared = null;
    await using disconnected = await render(
      <ProviderAuthenticationSection
        environmentId={ENV_ID}
        environmentLabel="HTTPS Host"
        instanceId={INSTANCE_ID}
        provider={makeOpenAIProvider()}
        readOnly={false}
      />,
    );
    expect(disconnected.container.querySelector("input[type='password']")).toBeNull();
    expect(state.respondCalls).toHaveLength(0);

    // 3. Inverse: plain LAN primary with protected Relay / SSH active alternate -> allowed.
    state.connectionPhase = "connected";
    state.entry = {
      target: lanTarget,
      profile: makeLanProfile(),
      alternateRoutes: [
        { target: relayTarget, profile: Option.none() },
        { target: sshTarget, profile: Option.none() },
      ],
      enabled: true,
    };
    state.prepared = makePrepared(
      relayTarget,
      "https://relay.example.test",
      "wss://relay.example.test/ws",
    );
    const relaySentinel = "sk-sentinel-relay-alternate-ok-11";
    await using relayAlternate = await render(
      <ProviderAuthenticationSection
        environmentId={ENV_ID}
        environmentLabel="Plain LAN Host"
        instanceId={INSTANCE_ID}
        provider={makeOpenAIProvider()}
        readOnly={false}
      />,
    );
    const relayInput =
      relayAlternate.container.querySelector<HTMLInputElement>("input[type='password']")!;
    expect(relayInput).not.toBeNull();
    await userEvent.type(relayInput, `${relaySentinel}{Enter}`);
    expect(relayInput.value).toBe("");
    expect(state.respondCalls).toHaveLength(1);

    // 4. Stale submit after live failover to insecure alternate / disconnect before React rerender.
    state.respondCalls = [];
    state.entry = {
      target: httpsTarget,
      profile: makeHttpsProfile(),
      alternateRoutes: [{ target: lanTarget, profile: makeLanProfile() }],
      enabled: true,
    };
    state.prepared = makePrepared(
      httpsTarget,
      "https://secure.example.test",
      "wss://secure.example.test/ws",
    );
    const blockedSentinel = "sk-sentinel-never-send-after-failover-88";
    await using activeEntry = await render(
      <ProviderAuthenticationSection
        environmentId={ENV_ID}
        environmentLabel="HTTPS Host"
        instanceId={INSTANCE_ID}
        provider={makeOpenAIProvider()}
        readOnly={false}
      />,
    );
    const activeInput =
      activeEntry.container.querySelector<HTMLInputElement>("input[type='password']")!;
    await userEvent.type(activeInput, blockedSentinel);
    // Simulate active prepared connection dropping/failing over to plain LAN right before submit.
    state.prepared = makePrepared(
      lanTarget,
      "http://192.168.1.55:3773",
      "ws://192.168.1.55:3773/ws",
    );
    await userEvent.keyboard("{Enter}");
    expect(activeInput.value).toBe("");
    expect(state.respondCalls).toHaveLength(0);
    await vi.waitFor(() => {
      expect(activeEntry.container.querySelector("[role='alert']")?.textContent).toContain(
        "HTTPS, SSH, relay, or localhost",
      );
      expect(activeEntry.container.textContent).not.toContain(blockedSentinel);
    });

    // 5. Async confirm dialog gap: route fails over to insecure LAN before confirm resolves.
    state.startCalls = [];
    state.authState = makeAuthState();
    state.prepared = makePrepared(
      httpsTarget,
      "https://secure.example.test",
      "wss://secure.example.test/ws",
    );
    state.confirmDeferred = Promise.withResolvers<boolean>();
    await using confirmGap = await render(
      <ProviderAuthenticationSection
        environmentId={ENV_ID}
        environmentLabel="HTTPS Host"
        instanceId={INSTANCE_ID}
        provider={makeOpenAIProvider({ auth: { status: "authenticated", canLogout: true } })}
        readOnly={false}
      />,
    );
    await confirmGap.getByRole("button", { name: "Change API key" }).click();
    state.prepared = null;
    state.confirmDeferred.resolve(true);
    await vi.waitFor(() => {
      expect(confirmGap.container.querySelector("[role='alert']")?.textContent).toContain(
        "HTTPS, SSH, relay, or localhost",
      );
    });
    expect(state.startCalls).toHaveLength(0);
  });

  it("tests once without refreshModels, confirms key replacement, and allows removing rejected keys via canLogout", async () => {
    setup();
    const authedProvider = makeOpenAIProvider({
      auth: { status: "authenticated", canLogout: true },
      models: [{ slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: {} }],
    });
    state.refreshResult = AsyncResult.success({ providers: [authedProvider] });

    await using screen = await render(
      <ProviderAuthenticationSection
        environmentId={ENV_ID}
        environmentLabel="Local Machine"
        instanceId={INSTANCE_ID}
        provider={authedProvider}
        readOnly={false}
      />,
    );

    await screen.getByRole("button", { name: "Test connection" }).click();
    expect(state.refreshCalls).toEqual([
      { environmentId: ENV_ID, input: { instanceId: INSTANCE_ID } },
    ]);
    await vi.waitFor(() => {
      expect(screen.container.textContent).toContain("Connection verified");
    });

    await screen.getByRole("button", { name: "Change API key" }).click();
    expect(state.confirmCalls.some((msg) => msg.includes("Replace the OpenAI API key"))).toBe(true);
    expect(state.startCalls).toEqual([
      { environmentId: ENV_ID, input: { instanceId: INSTANCE_ID } },
    ]);

    const rejectedProvider = makeOpenAIProvider({
      status: "error",
      message: "Saved API key rejected (401)",
      auth: { status: "unauthenticated", canLogout: true },
    });
    await using rejectedScreen = await render(
      <ProviderAuthenticationSection
        environmentId={ENV_ID}
        environmentLabel="Local Machine"
        instanceId={INSTANCE_ID}
        provider={rejectedProvider}
        readOnly={false}
      />,
    );

    await rejectedScreen.getByRole("button", { name: "Remove key" }).click();
    expect(state.logoutCalls).toEqual([
      { environmentId: ENV_ID, input: { instanceId: INSTANCE_ID } },
    ]);
  });

  it("renders shared OpenAI budget once across two accounts and persists budget settings", async () => {
    setup();
    const budget = makeBudget({
      monthlySpendLimitMicroUsd: 10_000_000,
      settledSpendMicroUsd: 11_250_000,
      activeReservedMicroUsd: 0,
      unresolvedHoldMicroUsd: 500_000,
      totalCommittedMicroUsd: 11_750_000,
      remainingMicroUsd: 0,
    });
    const providers = [
      makeOpenAIProvider({
        instanceId: ProviderInstanceId.make("openai_a"),
        auth: { status: "authenticated", canLogout: true },
        usageLimits: { checkedAt: "2026-12-15T11:00:00.000Z", windows: [], localBudget: budget },
      }),
      makeOpenAIProvider({
        instanceId: ProviderInstanceId.make("openai_b"),
        auth: { status: "authenticated", canLogout: true },
        usageLimits: { checkedAt: "2026-12-15T12:00:00.000Z", windows: [], localBudget: budget },
      }),
    ];

    await using screen = await render(
      <div style={{ width: 360 }}>
        <OpenAIProviderSettings
          environmentId={ENV_ID}
          environmentLabel="Local Machine"
          providers={providers}
        />
      </div>,
    );

    expect(screen.container.querySelectorAll("[data-testid='openai-local-budget']")).toHaveLength(
      1,
    );
    expect(screen.container.textContent).toContain("Over cap by $1.75");
    expect(screen.container.textContent).toContain("$11.25");
    expect(screen.container.textContent).toContain("UTC");

    const limitInput = page.getByLabelText("Monthly spend limit (USD)");
    await userEvent.clear(limitInput);
    await userEvent.type(limitInput, "25.50");
    await screen.getByRole("button", { name: "Save budget" }).click();
    await expect.element(screen.getByRole("alert")).toBeVisible();
    expect(state.updateSettingsCalls).toEqual([]);
    await screen.getByRole("switch", { name: "Promotional credits only" }).click();
    await screen.getByRole("button", { name: "Save budget" }).click();

    expect(state.updateSettingsCalls).toEqual([
      {
        openaiApiBudget: {
          monthlySpendLimitMicroUsd: 25_500_000,
          promotionalOnly: false,
          promotionalGrant: null,
          billingPeriodAnchorDay: 1,
          maxConcurrentRequests: 1,
          maxOutputTokens: 4_096,
        },
      },
    ]);

    await using zeroCap = await render(
      <OpenAIBudget
        localBudget={makeBudget({
          monthlySpendLimitMicroUsd: 0,
          settledSpendMicroUsd: 0,
          activeReservedMicroUsd: 0,
          unresolvedHoldMicroUsd: 0,
          totalCommittedMicroUsd: 0,
          remainingMicroUsd: 0,
          blockedByZeroCap: true,
        })}
      />,
    );
    expect(zeroCap.container.textContent).toContain("$0 cap blocks generation");
  });
});
