import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderLocalBudgetSnapshot,
} from "@egresscode/contracts";
import * as Option from "effect/Option";
import { describe, expect, it } from "vite-plus/test";

import {
  BearerConnectionProfile,
  type ConnectionCatalogEntry,
  type ConnectionRoute,
} from "./connection/catalog.ts";
import {
  BearerConnectionTarget,
  PrimaryConnectionTarget,
  RelayConnectionTarget,
  SshConnectionTarget,
  type ConnectionTarget,
  type PreparedConnection,
} from "./connection/model.ts";
import {
  assessOpenAIKeyTransport,
  canLogoutProviderAccount,
  classifyOpenAIAuthError,
  classifyOpenAIProviderStatus,
  computeOpenAIBudgetSummary,
  extractOpenAIConnectionTarget,
  formatMicroUsd,
  formatMicroUsdInput,
  formatOpenAIBudgetResetUtc,
  formatOpenAITargetScope,
  OPENAI_API_KEY_MAX_LENGTH,
  openAIAuthErrorMessage,
  openAIBudgetAlert,
  openAIGrantDraft,
  openAIGrantPatch,
  parseBoundedIntInput,
  parseUsdInputToMicroUsd,
  selectEnvironmentOpenAILocalBudget,
  validateOpenAIApiKeyInput,
} from "./openAIProvider.ts";

const ENV_ID = EnvironmentId.make("env-test");

it("alerts at the exact commitment thresholds without rounding up or alerting on a disabled budget", () => {
  const alert = (totalCommittedMicroUsd: number, monthlySpendLimitMicroUsd = 10_000) =>
    openAIBudgetAlert({ monthlySpendLimitMicroUsd, totalCommittedMicroUsd });
  expect([
    alert(1, 0),
    alert(4_999),
    alert(5_000),
    alert(7_499),
    alert(7_500),
    alert(9_000),
    alert(11_000),
  ]).toEqual([null, null, 50, 50, 75, 90, 90]);
});

it("requires a real future expiry and fresh confirmation without resetting grant usage on unrelated saves", () => {
  const budget = {
    monthlySpendLimitMicroUsd: 0,
    billingPeriodAnchorDay: 1,
    maxConcurrentRequests: 1,
    maxOutputTokens: 4_096,
  };
  const now = Date.parse("2026-12-10T00:00Z");
  const draft = {
    promotionalOnly: true,
    organizationId: "org-example",
    balance: "1.23",
    expiry: "2026-12-20 12:00",
    confirm: true,
  };
  expect(openAIGrantPatch(budget, { ...draft, confirm: false }, false, now)).toBeNull();
  expect(openAIGrantPatch(budget, { ...draft, expiry: "2027-02-31 00:00" }, false, now)).toBeNull();
  const patch = openAIGrantPatch(budget, draft, false, now)!;
  expect(patch.promotionalGrant?.balanceMicroUsd).toBe(1_230_000);
  const saved = { ...budget, ...patch };
  expect(openAIGrantPatch(saved, openAIGrantDraft(saved), false, now + 3600)).toEqual({});
  expect(openAIGrantPatch(saved, { ...draft, promotionalOnly: false }, false, now)).toEqual({
    promotionalOnly: false,
    promotionalGrant: null,
  });
});

function makeEntry(
  target: ConnectionCatalogEntry["target"],
  profile: ConnectionCatalogEntry["profile"] = Option.none(),
  alternateRoutes?: ReadonlyArray<ConnectionRoute>,
): ConnectionCatalogEntry {
  return {
    target,
    profile,
    enabled: true,
    ...(alternateRoutes && alternateRoutes.length > 0 ? { alternateRoutes } : {}),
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

function makeBudget(
  overrides: Partial<ServerProviderLocalBudgetSnapshot> = {},
): ServerProviderLocalBudgetSnapshot {
  return {
    scope: "application",
    periodStartAt: "2026-12-01T00:00:00.000Z",
    periodEndAt: "2027-01-01T00:00:00.000Z",
    anchorDay: 1,
    monthlySpendLimitMicroUsd: 25_000_000,
    settledSpendMicroUsd: 5_000_000,
    activeReservedMicroUsd: 1_500_000,
    unresolvedHoldMicroUsd: 500_000,
    totalCommittedMicroUsd: 7_000_000,
    remainingMicroUsd: 18_000_000,
    activeConcurrentRequests: 1,
    maxConcurrentRequests: 2,
    maxOutputTokens: 4_096,
    unresolvedRequestCount: 1,
    blockedByZeroCap: false,
    isLocalEstimateOnly: true,
    ...overrides,
  };
}

function makeOpenAIProvider(overrides: Partial<ServerProvider> = {}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("openai"),
    driver: ProviderDriverKind.make("openai"),
    displayName: "OpenAI API",
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated", canLogout: true },
    checkedAt: "2026-12-15T12:00:00.000Z",
    models: [{ slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: {} }],
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

describe("openAIProvider helpers", () => {
  it("validates API keys against server 1,024-char and whitespace rules", () => {
    expect(validateOpenAIApiKeyInput("   ")).toEqual({ ok: false, error: "empty" });
    expect(validateOpenAIApiKeyInput("sk-with space")).toEqual({
      ok: false,
      error: "invalid_format",
    });
    expect(validateOpenAIApiKeyInput("sk-line\nbreak")).toEqual({
      ok: false,
      error: "invalid_format",
    });
    expect(validateOpenAIApiKeyInput("x".repeat(OPENAI_API_KEY_MAX_LENGTH + 1))).toEqual({
      ok: false,
      error: "invalid_format",
    });
    expect(validateOpenAIApiKeyInput("  sk-test-valid-123  ")).toEqual({
      ok: true,
      apiKey: "sk-test-valid-123",
    });
  });

  it("permits active local loopback, TLS, relay and SSH routes and blocks unprotected remote HTTP", () => {
    const loopbackTarget = new PrimaryConnectionTarget({
      environmentId: ENV_ID,
      label: "Local",
      httpBaseUrl: "http://127.0.0.1:3773",
      wsBaseUrl: "ws://127.0.0.1:3773",
    });
    const loopback = makeEntry(loopbackTarget);
    expect(
      assessOpenAIKeyTransport(
        loopback,
        makePrepared(loopbackTarget, "http://127.0.0.1:3773", "ws://127.0.0.1:3773/ws"),
      ),
    ).toEqual({ allowed: true, kind: "local" });

    const tlsTarget = new BearerConnectionTarget({
      environmentId: ENV_ID,
      label: "Remote TLS",
      connectionId: "conn-tls",
    });
    const tls = makeEntry(
      tlsTarget,
      Option.some(
        new BearerConnectionProfile({
          connectionId: "conn-tls",
          environmentId: ENV_ID,
          label: "Remote TLS",
          httpBaseUrl: "https://host.example.com",
          wsBaseUrl: "wss://host.example.com",
        }),
      ),
    );
    expect(
      assessOpenAIKeyTransport(
        tls,
        makePrepared(tlsTarget, "https://host.example.com", "wss://host.example.com/ws"),
      ),
    ).toEqual({ allowed: true, kind: "tls" });

    const relayTarget = new RelayConnectionTarget({ environmentId: ENV_ID, label: "Relay" });
    const relay = makeEntry(relayTarget);
    expect(
      assessOpenAIKeyTransport(
        relay,
        makePrepared(relayTarget, "https://relay.example.com", "wss://relay.example.com/ws"),
      ),
    ).toEqual({ allowed: true, kind: "relay" });

    const sshTarget = new SshConnectionTarget({
      environmentId: ENV_ID,
      label: "SSH",
      connectionId: "conn-ssh",
    });
    const ssh = makeEntry(sshTarget);
    expect(
      assessOpenAIKeyTransport(
        ssh,
        makePrepared(sshTarget, "http://127.0.0.1:41234", "ws://127.0.0.1:41234/ws"),
      ),
    ).toEqual({ allowed: true, kind: "ssh" });

    const plainTarget = new BearerConnectionTarget({
      environmentId: ENV_ID,
      label: "Plain LAN",
      connectionId: "conn-lan",
    });
    const plainRemote = makeEntry(
      plainTarget,
      Option.some(
        new BearerConnectionProfile({
          connectionId: "conn-lan",
          environmentId: ENV_ID,
          label: "Plain LAN",
          httpBaseUrl: "http://192.168.1.50:3773",
          wsBaseUrl: "ws://192.168.1.50:3773",
        }),
      ),
    );
    expect(
      assessOpenAIKeyTransport(
        plainRemote,
        makePrepared(plainTarget, "http://192.168.1.50:3773", "ws://192.168.1.50:3773/ws"),
      ),
    ).toEqual({
      allowed: false,
      kind: "unprotected_remote",
    });
    expect(assessOpenAIKeyTransport(null, null)).toEqual({ allowed: false, kind: "unknown" });
  });

  it("evaluates the active alternate route instead of saved primary and rejects disconnected, unmapped, or invalid routes", () => {
    const httpsPrimary = new BearerConnectionTarget({
      environmentId: ENV_ID,
      label: "Primary HTTPS",
      connectionId: "conn-https",
    });
    const httpsProfile = Option.some(
      new BearerConnectionProfile({
        connectionId: "conn-https",
        environmentId: ENV_ID,
        label: "Primary HTTPS",
        httpBaseUrl: "https://secure.example.com",
        wsBaseUrl: "wss://secure.example.com",
      }),
    );
    const plainLanTarget = new BearerConnectionTarget({
      environmentId: ENV_ID,
      label: "LAN Fallback",
      connectionId: "conn-lan",
    });
    const plainLanProfile = Option.some(
      new BearerConnectionProfile({
        connectionId: "conn-lan",
        environmentId: ENV_ID,
        label: "LAN Fallback",
        httpBaseUrl: "http://192.168.1.50:3773",
        wsBaseUrl: "ws://192.168.1.50:3773",
      }),
    );
    const relayTarget = new RelayConnectionTarget({ environmentId: ENV_ID, label: "Relay" });
    const sshTarget = new SshConnectionTarget({
      environmentId: ENV_ID,
      label: "SSH",
      connectionId: "conn-ssh",
    });
    const loopbackTarget = new BearerConnectionTarget({
      environmentId: ENV_ID,
      label: "Localhost",
      connectionId: "conn-loopback",
    });
    const loopbackProfile = Option.some(
      new BearerConnectionProfile({
        connectionId: "conn-loopback",
        environmentId: ENV_ID,
        label: "Localhost",
        httpBaseUrl: "http://127.0.0.1:3773",
        wsBaseUrl: "ws://127.0.0.1:3773",
      }),
    );

    // Permissive saved primary (HTTPS) with insecure active alternate (plain LAN) -> reject.
    const httpsPrimaryWithLanFallback = makeEntry(httpsPrimary, httpsProfile, [
      { target: plainLanTarget, profile: plainLanProfile },
    ]);
    expect(
      assessOpenAIKeyTransport(
        httpsPrimaryWithLanFallback,
        makePrepared(plainLanTarget, "http://192.168.1.50:3773", "ws://192.168.1.50:3773/ws"),
      ),
    ).toEqual({ allowed: false, kind: "unprotected_remote" });

    // Disconnected or missing active connection must NEVER fall back to routes[0].
    expect(assessOpenAIKeyTransport(httpsPrimaryWithLanFallback, null)).toEqual({
      allowed: false,
      kind: "unknown",
    });
    expect(assessOpenAIKeyTransport(httpsPrimaryWithLanFallback, undefined)).toEqual({
      allowed: false,
      kind: "unknown",
    });
    expect(
      assessOpenAIKeyTransport(
        httpsPrimaryWithLanFallback,
        makePrepared(httpsPrimary, "https://secure.example.com", "wss://secure.example.com/ws"),
        { connected: false },
      ),
    ).toEqual({ allowed: false, kind: "unknown" });

    // Unmapped active target must NEVER silently fall back to routes[0].
    const unmappedTarget = new BearerConnectionTarget({
      environmentId: ENV_ID,
      label: "Unknown",
      connectionId: "conn-unmapped",
    });
    expect(
      assessOpenAIKeyTransport(
        httpsPrimaryWithLanFallback,
        makePrepared(unmappedTarget, "https://secure.example.com", "wss://secure.example.com/ws"),
      ),
    ).toEqual({ allowed: false, kind: "unknown" });

    // Inverse: unprotected saved primary (plain LAN) with protected active alternates -> allow.
    const lanPrimaryWithProtectedAlternates = makeEntry(plainLanTarget, plainLanProfile, [
      { target: httpsPrimary, profile: httpsProfile },
      { target: relayTarget, profile: Option.none() },
      { target: sshTarget, profile: Option.none() },
      { target: loopbackTarget, profile: loopbackProfile },
    ]);
    expect(
      assessOpenAIKeyTransport(
        lanPrimaryWithProtectedAlternates,
        makePrepared(httpsPrimary, "https://secure.example.com", "wss://secure.example.com/ws"),
      ),
    ).toEqual({ allowed: true, kind: "tls" });
    expect(
      assessOpenAIKeyTransport(
        lanPrimaryWithProtectedAlternates,
        makePrepared(relayTarget, "https://relay.example.com", "wss://relay.example.com/ws"),
      ),
    ).toEqual({ allowed: true, kind: "relay" });
    expect(
      assessOpenAIKeyTransport(
        lanPrimaryWithProtectedAlternates,
        makePrepared(sshTarget, "http://127.0.0.1:41234", "ws://127.0.0.1:41234/ws"),
      ),
    ).toEqual({ allowed: true, kind: "ssh" });
    expect(
      assessOpenAIKeyTransport(
        lanPrimaryWithProtectedAlternates,
        makePrepared(loopbackTarget, "http://127.0.0.1:3773", "ws://127.0.0.1:3773/ws"),
      ),
    ).toEqual({ allowed: true, kind: "local" });

    // Invalid routes & mismatched / downgraded prepared URLs -> reject.
    const missingProfileEntry = makeEntry(httpsPrimary, Option.none());
    expect(
      assessOpenAIKeyTransport(
        missingProfileEntry,
        makePrepared(httpsPrimary, "https://secure.example.com", "wss://secure.example.com/ws"),
      ),
    ).toEqual({ allowed: false, kind: "unknown" });

    expect(
      assessOpenAIKeyTransport(
        httpsPrimaryWithLanFallback,
        makePrepared(httpsPrimary, "not-a-url", "wss://secure.example.com/ws"),
      ),
    ).toEqual({ allowed: false, kind: "unknown" });

    expect(
      assessOpenAIKeyTransport(
        httpsPrimaryWithLanFallback,
        makePrepared(httpsPrimary, "https://secure.example.com", "ws://secure.example.com/ws"),
      ),
    ).toEqual({ allowed: false, kind: "unprotected_remote" });

    expect(
      assessOpenAIKeyTransport(
        httpsPrimaryWithLanFallback,
        makePrepared(httpsPrimary, "https://other.example.com", "wss://other.example.com/ws"),
      ),
    ).toEqual({ allowed: false, kind: "unknown" });

    expect(
      assessOpenAIKeyTransport(
        lanPrimaryWithProtectedAlternates,
        makePrepared(relayTarget, "http://192.168.1.50:3773", "ws://192.168.1.50:3773/ws"),
      ),
    ).toEqual({ allowed: false, kind: "unprotected_remote" });

    const otherEnvTarget = new PrimaryConnectionTarget({
      environmentId: EnvironmentId.make("env-other"),
      label: "Other",
      httpBaseUrl: "http://127.0.0.1:3773",
      wsBaseUrl: "ws://127.0.0.1:3773",
    });
    expect(
      assessOpenAIKeyTransport(
        httpsPrimaryWithLanFallback,
        makePrepared(otherEnvTarget, "http://127.0.0.1:3773", "ws://127.0.0.1:3773/ws"),
      ),
    ).toEqual({ allowed: false, kind: "unknown" });
  });

  it("never echoes synthetic sentinel secrets in classified error messages", () => {
    const sentinel = "sk-sentinel-never-echo-99887766";
    const cases = [
      new Error(`401 Unauthorized for key ${sentinel}`),
      new Error(`403 permission_error ${sentinel}`),
      new Error(`network unreachable ${sentinel}`),
      new Error(`unexpected boom ${sentinel}`),
      { _tag: "EnvironmentAuthorizationError", message: `denied ${sentinel}` },
      { _tag: "Interrupt", detail: sentinel },
    ];
    for (const err of cases) {
      const code = classifyOpenAIAuthError(err);
      const message = openAIAuthErrorMessage(code);
      expect(message).not.toContain(sentinel);
      expect(message.length).toBeGreaterThan(0);
    }
  });

  it("allows logout whenever auth.canLogout is true even when credentials were rejected", () => {
    const rejected = makeOpenAIProvider({
      status: "error",
      auth: { status: "unauthenticated", canLogout: true },
    });
    expect(canLogoutProviderAccount(rejected, false)).toBe(true);
    expect(
      canLogoutProviderAccount(
        makeOpenAIProvider({ auth: { status: "authenticated", canLogout: false } }),
        true,
      ),
    ).toBe(false);
  });

  it("selects one environment-wide localBudget across multiple OpenAI accounts", () => {
    const older = makeOpenAIProvider({
      instanceId: ProviderInstanceId.make("openai_a"),
      checkedAt: "2026-12-15T10:00:00.000Z",
      usageLimits: {
        checkedAt: "2026-12-15T10:00:00.000Z",
        windows: [],
        localBudget: makeBudget({ settledSpendMicroUsd: 1_000_000 }),
      },
    });
    const newer = makeOpenAIProvider({
      instanceId: ProviderInstanceId.make("openai_b"),
      checkedAt: "2026-12-15T12:00:00.000Z",
      usageLimits: {
        checkedAt: "2026-12-15T12:00:00.000Z",
        windows: [],
        localBudget: makeBudget({ settledSpendMicroUsd: 2_500_000 }),
      },
    });
    const unauth = makeOpenAIProvider({
      instanceId: ProviderInstanceId.make("openai_c"),
      auth: { status: "unauthenticated", canLogout: false },
      usageLimits: {
        checkedAt: "2026-12-15T13:00:00.000Z",
        windows: [],
        localBudget: makeBudget({ settledSpendMicroUsd: 9_999_999 }),
      },
    });

    const selected = selectEnvironmentOpenAILocalBudget([older, newer, unauth]);
    expect(selected?.settledSpendMicroUsd).toBe(2_500_000);
  });

  it("preserves over-cap totals, zero-cap blocking, USD parsing and target formatting", () => {
    const overCap = computeOpenAIBudgetSummary(
      makeBudget({
        monthlySpendLimitMicroUsd: 10_000_000,
        settledSpendMicroUsd: 11_250_000,
        activeReservedMicroUsd: 0,
        unresolvedHoldMicroUsd: 0,
        totalCommittedMicroUsd: 11_250_000,
        remainingMicroUsd: 0,
      }),
    );
    expect(overCap.isOverCap).toBe(true);
    expect(overCap.overCapMicroUsd).toBe(1_250_000);
    expect(overCap.usedPercent).toBe(100);

    expect(parseUsdInputToMicroUsd("0")).toBe(0);
    expect(parseUsdInputToMicroUsd("0.05")).toBe(50_000);
    expect(parseUsdInputToMicroUsd("$12.50")).toBe(12_500_000);
    expect(parseUsdInputToMicroUsd("-1")).toBeNull();
    expect(parseUsdInputToMicroUsd("1.1234567")).toBeNull();
    expect(formatMicroUsdInput(50_000)).toBe("0.05");
    expect(formatMicroUsd(1_840)).toBe("$0.0018");
    expect(formatMicroUsd(0)).toBe("$0.00");
    expect(parseBoundedIntInput("31", 1, 31)).toBe(31);
    expect(parseBoundedIntInput("32", 1, 31)).toBeNull();
    expect(formatOpenAIBudgetResetUtc("2027-01-01T00:00:00.000Z")).toContain("UTC");

    const target = extractOpenAIConnectionTarget({
      organizationId: " org-abc ",
      projectId: " proj_123 ",
    });
    expect(formatOpenAITargetScope(target)).toBe("org-abc / proj_123");

    expect(classifyOpenAIProviderStatus(makeOpenAIProvider({ enabled: false }))).toBe("disabled");
    expect(
      classifyOpenAIProviderStatus(makeOpenAIProvider({ models: [], status: "warning" })),
    ).toBe("no_priced_models");
  });
});
