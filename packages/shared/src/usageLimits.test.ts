import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  UsageLimitSourceId,
  UsageLimitSourceSnapshots,
} from "@egresscode/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  type LimitAccount,
  canAutomaticallySelectProvider,
  canAutomaticallySubstituteProvider,
  canCarryProviderSelectionToEnvironment,
  createExplicitBillingAccountRequiredSelection,
  createUsageLimitCircuitBreaker,
  EXPLICIT_BILLING_ACCOUNT_REQUIRED_INSTANCE_ID,
  DEVIN_RATE_LIMIT_WINDOW_ID,
  displayLimitWindows,
  cursorUsageWindowDetails,
  collectProviderUsageLimits,
  hasProviderUsageLimits,
  nextProviderUsageLimitsDeadlineMs,
  sameUsageLimitCommandCoverage,
  USAGE_LIMIT_INSTANCE_SCOPE,
  withUsageLimitsCommands,
  collectLimitAccounts,
  collectExternalUsageLinks,
  collectLimitPools,
  elapsedShare,
  exhaustedUsageWindow,
  isExplicitBillingProviderDriver,
  isUsageLimitAlternateEligible,
  parseUsageLimitResetAtMs,
  paceOf,
  paceRemainingPercent,
  requiresExplicitBillingSelection,
  resolveProviderBillingDriver,
  usesChatGptSharing,
  resolveDevinUsageLimitVisibility,
  resolveNewThreadModelSelection,
  usageLimitAlternateSelections,
  usageLimitProviderKind,
} from "./usageLimits.ts";
import {
  collectDevinDisplayIdentities,
  collectLimitNotices,
  devinLimitsPresentation,
  devinUsageWindowDetails,
} from "./usageLimitsCopy.ts";

const decodeUsageLimitSources = Schema.decodeSync(UsageLimitSourceSnapshots);

const now = Date.parse("2026-09-03T12:00:00.000Z");

const window = {
  id: "five_hour",
  kind: "session",
  label: "Session",
  usedPercent: 40,
  windowDurationMins: 300,
  resetsAt: "2026-09-03T14:00:00.000Z",
} as const;

function provider(overrides: Partial<ServerProvider>): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-09-03T11:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

describe("new thread model fallback", () => {
  const selection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.1-sol" };
  const fallback = { instanceId: ProviderInstanceId.make("claude"), model: "claude-fable-5-1" };
  const limited = provider({
    usageLimits: {
      checkedAt: "2026-09-03T11:00:00.000Z",
      windows: [{ ...window, usedPercent: 100 }],
    },
  });
  const available = provider({
    instanceId: fallback.instanceId,
    driver: ProviderDriverKind.make("claudeAgent"),
  });

  const defaults = {
    defaultSelection: selection,
    fallbackSelection: fallback,
    providers: [limited, available],
    now,
  };
  it.each([
    ["exhausted default", {}, fallback],
    ["explicit selection", { explicitSelection: selection }, selection],
    ["missing default", { defaultSelection: null }, null],
    ["no fallback", { fallbackSelection: null }, selection],
    ["expired window", { now: Date.parse("2026-09-04T00:00:00Z") }, selection],
    [
      "environment disabled",
      {
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            [fallback.instanceId]: { driver: available.driver, enabled: false, config: {} },
          },
        },
      },
      selection,
    ],
  ] as const)("resolves %s", (_name, overrides, expected) => {
    expect(resolveNewThreadModelSelection({ ...defaults, ...overrides }).selection).toEqual(
      expected,
    );
  });
  it.each([
    { enabled: false },
    { installed: false },
    { auth: { status: "unauthenticated" as const } },
    { availability: "unavailable" as const },
    { usageLimits: limited.usageLimits },
  ])("rejects an unusable fallback: %j", (overrides) => {
    expect(
      resolveNewThreadModelSelection({
        ...defaults,
        providers: [limited, { ...available, ...overrides }],
      }).selection,
    ).toEqual(selection);
  });
  it.each([undefined, "invalid"])("treats an unknown reset as exhausted: %s", (resetsAt) => {
    expect(
      exhaustedUsageWindow(
        provider({
          usageLimits: {
            checkedAt: limited.checkedAt,
            windows: [{ ...window, usedPercent: 100, resetsAt }],
          },
        }),
        now,
      ),
    ).toBeDefined();
  });
  it.each([
    ["cursor", ["autoPercentUsed"], "claude-opus-5-5", false, undefined, undefined],
    ["cursor", ["autoPercentUsed"], "composer-2.5", false, undefined, undefined],
    ["cursor", ["autoPercentUsed", "apiPercentUsed"], "composer-2.5", true, undefined, undefined],
    ["antigravity", ["gemini-weekly"], "claude-opus-5-5", false, undefined, undefined],
    ["antigravity", ["3p-weekly"], "claude-opus-5-5", true, undefined, undefined],
    ["antigravity", ["gemini-weekly"], "antigravity-default", true, undefined, undefined],
    ["codex", ["individual"], "gpt-5.5", true, undefined, undefined],
    ["opencode", ["go_weekly"], "opencode/big-pickle", false, undefined, undefined],
    ["opencode", ["go_weekly"], "opencode-go/big-pickle", true, undefined, undefined],
    ["opencode", ["budget_model"], "opencode/other", false, ["opencode/limited"], undefined],
    ["opencode", ["budget_model"], "opencode/limited", true, ["opencode/limited"], undefined],
    [
      "opencode",
      ["budget_set"],
      "other/model",
      false,
      ["opencode/limited", "opencode/second"],
      undefined,
    ],
    [
      "opencode",
      ["budget_set"],
      "opencode/second",
      true,
      ["opencode/limited", "opencode/second"],
      undefined,
    ],
    ["opencode", ["budget_empty"], "opencode/other", false, [], undefined],
    [
      "opencode",
      ["budget_all"],
      "anthropic/claude",
      false,
      undefined,
      ["opencode", "console-custom"],
    ],
    [
      "opencode",
      ["budget_all"],
      "opencode-go/model",
      false,
      undefined,
      ["opencode", "console-custom"],
    ],
    ["opencode", ["budget_all"], "opencode/model", true, undefined, ["opencode", "console-custom"]],
    [
      "opencode",
      ["budget_all"],
      "console-custom/model",
      true,
      undefined,
      ["opencode", "console-custom"],
    ],
    ["opencode", ["budget_all"], "opencode/model", false, undefined, []],
  ] as const)(
    "matches %s pools %s to %s",
    (driver, ids, model, usesFallback, modelIds, providerIds) => {
      const defaultSelection = { ...selection, model };
      expect(
        resolveNewThreadModelSelection({
          ...defaults,
          defaultSelection,
          providers: [
            provider({
              driver: ProviderDriverKind.make(driver),
              usageLimits: {
                checkedAt: limited.checkedAt,
                windows: ids.map((id) => ({
                  ...window,
                  id,
                  usedPercent: 100,
                  ...(modelIds === undefined ? {} : { modelIds }),
                  ...(providerIds === undefined ? {} : { providerIds }),
                })),
              },
            }),
            available,
          ],
        }).selection,
      ).toEqual(usesFallback ? fallback : defaultSelection);
    },
  );
});

describe("usageLimitAlternateSelections", () => {
  const model = (slug: string, name = slug, isDefault = false) => ({
    slug,
    name,
    isCustom: false,
    isDefault,
    capabilities: null,
  });

  it("rechecks provider and model eligibility against the current snapshot and reset time", () => {
    const modelId = "gpt-5.4";
    const candidate = provider({ models: [model(modelId)] });
    for (const override of [
      { enabled: false },
      { installed: false },
      { status: "disabled" },
      { auth: { status: "unauthenticated" } },
      { auth: { status: "unknown" } },
      { availability: "unavailable" },
      { updateRequiredModels: [{ slug: modelId, name: modelId, minVersion: "2.0.0" }] },
    ] satisfies ReadonlyArray<Partial<ServerProvider>>) {
      expect(isUsageLimitAlternateEligible({ ...candidate, ...override }, modelId, now)).toBe(
        false,
      );
    }
    expect(isUsageLimitAlternateEligible(undefined, modelId, now)).toBe(false);

    for (const resetAt of [undefined, null, "", " ", "not-a-date"]) {
      expect(parseUsageLimitResetAtMs(resetAt)).toBeNull();
    }
    const resetAt = "2026-09-03T14:00:00.000Z";
    const resetMs = Date.UTC(2026, 8, 3, 14);
    expect(parseUsageLimitResetAtMs(resetAt)).toBe(resetMs);
    const limited = provider({
      ...candidate,
      usageLimits: {
        checkedAt: candidate.checkedAt,
        windows: [{ ...window, usedPercent: 100, resetsAt: resetAt }],
      },
    });
    expect(isUsageLimitAlternateEligible(limited, modelId, now)).toBe(false);
    expect(isUsageLimitAlternateEligible(limited, modelId, resetMs)).toBe(true);
  });

  it("prioritizes fallback with preserved options, caps same-instance models at 3, and caps total at 6", () => {
    const projectId = ProjectId.make("project:alt");
    const limitedInstance = ProviderInstanceId.make("opencode");
    const claudeInstance = ProviderInstanceId.make("claudeAgent");
    const codexInstance = ProviderInstanceId.make("codex");
    const geminiInstance = ProviderInstanceId.make("gemini");
    const cursorInstance = ProviderInstanceId.make("cursor");
    const disabledInstance = ProviderInstanceId.make("grok");

    const providers: ReadonlyArray<ServerProvider> = [
      provider({
        instanceId: limitedInstance,
        driver: ProviderDriverKind.make("opencode"),
        displayName: "OpenCode",
        models: [
          model("opencode/limited", "Limited", true),
          model("opencode/alt-1", "Alt 1"),
          model("opencode/alt-2", "Alt 2"),
          model("opencode/alt-3", "Alt 3"),
          model("opencode/alt-4", "Alt 4"),
        ],
        usageLimits: {
          checkedAt: "2026-09-03T11:00:00.000Z",
          windows: [
            {
              ...window,
              id: "budget_model",
              usedPercent: 100,
              modelIds: ["opencode/limited"],
            },
          ],
        },
      }),
      provider({
        instanceId: claudeInstance,
        driver: ProviderDriverKind.make("claudeAgent"),
        displayName: "Claude",
        models: [
          model("claude-sonnet-4-6", "Sonnet 4.6", true),
          model("claude-opus-4-6", "Opus 4.6"),
        ],
      }),
      provider({
        instanceId: codexInstance,
        driver: ProviderDriverKind.make("codex"),
        displayName: "Codex",
        models: [model("gpt-5.4", "GPT-5.4", true)],
      }),
      provider({
        instanceId: geminiInstance,
        driver: ProviderDriverKind.make("gemini"),
        displayName: "Gemini",
        models: [model("gemini-2.5-pro", "Gemini 2.5 Pro", true)],
      }),
      provider({
        instanceId: cursorInstance,
        driver: ProviderDriverKind.make("cursor"),
        displayName: "Cursor",
        models: [model("composer-2.5", "Composer 2.5", true)],
      }),
      provider({
        instanceId: disabledInstance,
        driver: ProviderDriverKind.make("grok"),
        displayName: "Grok",
        models: [model("grok-4", "Grok 4", true)],
      }),
    ];

    const limitedSelection = { instanceId: limitedInstance, model: "opencode/limited" };
    const alternateInput = {
      limitedSelection,
      fallbackSelection: {
        instanceId: claudeInstance,
        model: "claude-opus-4-6",
        options: [{ id: "effort", value: "high" }],
      },
      providers,
      now,
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: {
          [limitedInstance]: { driver: ProviderDriverKind.make("opencode"), enabled: true },
          [claudeInstance]: { driver: ProviderDriverKind.make("claudeAgent"), enabled: true },
          [codexInstance]: { driver: ProviderDriverKind.make("codex"), enabled: true },
          [geminiInstance]: { driver: ProviderDriverKind.make("gemini"), enabled: true },
          [cursorInstance]: { driver: ProviderDriverKind.make("cursor"), enabled: true },
          [disabledInstance]: { driver: ProviderDriverKind.make("grok"), enabled: true },
        },
        projectSettingsOverrides: {
          [projectId]: {
            providerInstances: {
              [disabledInstance]: { enabled: false },
            },
          },
        },
      },
      projectId,
    };
    const alternates = usageLimitAlternateSelections(alternateInput);

    expect(alternates).toHaveLength(6);
    expect(alternates[0]).toEqual({
      selection: {
        instanceId: claudeInstance,
        model: "claude-opus-4-6",
        options: [{ id: "effort", value: "high" }],
      },
      label: "Claude · Opus 4.6",
      description: "Continue now on Claude with Opus 4.6.",
    });
    expect(alternates.slice(1, 4).map((alt) => alt.selection.model)).toEqual([
      "opencode/alt-1",
      "opencode/alt-2",
      "opencode/alt-3",
    ]);
    expect(alternates.slice(4).map((alt) => alt.selection.instanceId)).toEqual([
      claudeInstance,
      codexInstance,
    ]);
    expect(alternates.some((alt) => alt.selection.instanceId === disabledInstance)).toBe(false);

    const roleFallbackSelection = {
      ...alternateInput.fallbackSelection,
      options: [{ id: "effort", value: "low" }],
    };
    const deduplicated = usageLimitAlternateSelections({
      ...alternateInput,
      roleFallbackSelection,
    });
    expect(deduplicated.map((alternate) => alternate.selection)).toEqual([
      roleFallbackSelection,
      ...alternates.slice(1).map((alternate) => alternate.selection),
    ]);
    const distinctRoleFallback = { instanceId: codexInstance, model: "gpt-5.4" };
    expect(
      usageLimitAlternateSelections({
        ...alternateInput,
        roleFallbackSelection: distinctRoleFallback,
      })
        .slice(0, 2)
        .map((alternate) => alternate.selection),
    ).toEqual([distinctRoleFallback, alternateInput.fallbackSelection]);

    for (const ineligible of [
      null,
      limitedSelection,
      { instanceId: disabledInstance, model: "grok-4" },
    ]) {
      expect(
        usageLimitAlternateSelections({ ...alternateInput, roleFallbackSelection: ineligible }),
      ).toEqual(alternates);
    }
  });

  it("returns empty when all other providers are exhausted, unauthenticated, unavailable, or update-required", () => {
    const exhaustedWindow = {
      checkedAt: "2026-09-03T11:00:00.000Z",
      windows: [{ ...window, usedPercent: 100 }],
    };
    const alternates = usageLimitAlternateSelections({
      limitedSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      fallbackSelection: {
        instanceId: ProviderInstanceId.make("claude"),
        model: "claude-sonnet-4-6",
      },
      providers: [
        provider({
          instanceId: ProviderInstanceId.make("codex"),
          models: [model("gpt-5.4", "GPT-5.4", true)],
          usageLimits: exhaustedWindow,
        }),
        provider({
          instanceId: ProviderInstanceId.make("claude"),
          driver: ProviderDriverKind.make("claudeAgent"),
          models: [model("claude-sonnet-4-6", "Sonnet 4.6", true)],
          usageLimits: exhaustedWindow,
        }),
        provider({
          instanceId: ProviderInstanceId.make("gemini"),
          driver: ProviderDriverKind.make("gemini"),
          auth: { status: "unauthenticated" },
          models: [model("gemini-2.5-pro", "Gemini 2.5 Pro", true)],
        }),
        provider({
          instanceId: ProviderInstanceId.make("cursor"),
          driver: ProviderDriverKind.make("cursor"),
          availability: "unavailable",
          models: [model("composer-2.5", "Composer 2.5", true)],
        }),
        provider({
          instanceId: ProviderInstanceId.make("grok"),
          driver: ProviderDriverKind.make("grok"),
          models: [model("grok-4", "Grok 4", true)],
          updateRequiredModels: [{ slug: "grok-4", name: "Grok 4", minVersion: "2.0.0" }],
        }),
      ],
      now,
    });
    expect(alternates).toEqual([]);
  });
});

describe("pace", () => {
  it("places the clock three fifths through a five-hour window with two hours left", () => {
    expect(elapsedShare(window, now)).toBeCloseTo(0.6);
    expect(paceRemainingPercent(window, now)).toBe(40);
    expect(paceOf(window, now)).toBe("under");
    expect(paceOf({ ...window, usedPercent: 62 }, now)).toBe("on");
    expect(paceOf({ ...window, usedPercent: 80 }, now)).toBe("ahead");
  });
});

describe("pools", () => {
  const checkedAt = "2026-09-03T11:00:00.000Z";
  const weekly = {
    id: "seven_day",
    kind: "weekly",
    label: "Weekly",
    windowDurationMins: 7 * 24 * 60,
    resetsAt: "2026-09-06T12:00:00.000Z",
  } as const;
  const claude = ProviderDriverKind.make("claudeAgent");
  const source = {
    id: UsageLimitSourceId.make("hub"),
    kind: "cliproxy" as const,
    label: "hub",
    checkedAt,
  };
  const laptop = { entry: { target: { label: "Laptop" } } };

  it("merges one account reported natively on two environments and by a hub into one entry", () => {
    const native = provider({
      driver: claude,
      instanceId: ProviderInstanceId.make("claude"),
      auth: { status: "authenticated", email: "Same@example.com" },
      usageLimits: { checkedAt, windows: [{ ...window, usedPercent: 40 }] },
    });
    const input = new Map([
      [EnvironmentId.make("env-a"), { ...laptop, serverConfig: { providers: [native] } }],
      [
        EnvironmentId.make("env-b"),
        {
          entry: { target: { label: "Desktop" } },
          serverConfig: {
            providers: [
              {
                ...native,
                usageLimits: {
                  checkedAt: "2026-09-03T11:30:00.000Z",
                  windows: [{ ...window, usedPercent: 55 }],
                },
              },
            ],
            usageLimitSources: [
              {
                ...source,
                accounts: [
                  {
                    id: "claude-same@example.com.json",
                    driver: claude,
                    email: "same@example.com",
                    plan: "Claude Subscription",
                    usageLimits: { checkedAt, windows: [{ ...window, usedPercent: 10 }] },
                  },
                ],
              },
            ],
          },
        },
      ],
    ]);
    const accounts = collectLimitAccounts(input);
    expect(accounts).toHaveLength(1);
    expect(accounts[0]).toMatchObject({
      key: "env-a:claude",
      sourceLabel: null,
      redeem: { environmentId: "env-b", input: { instanceId: "claude" } },
      environments: [
        { environmentId: "env-a", label: "Laptop" },
        { environmentId: "env-b", label: "Desktop" },
      ],
    });
    expect(accounts[0]?.limits.windows[0]?.usedPercent).toBe(55);
  });

  it("uses the freshest reported plan even when the newest quota has no plan", () => {
    const snapshot = (label: string | undefined, checkedAt: string, usedPercent: number) =>
      provider({
        driver: claude,
        auth: { status: "authenticated", email: "same@example.com", label },
        usageLimits: { checkedAt, windows: [{ ...window, usedPercent }] },
      });
    const stale = snapshot("Claude Team Subscription", checkedAt, 40);
    const fresh = snapshot("Claude Max Subscription", "2026-09-03T11:30:00.000Z", 7);
    const newest = snapshot(undefined, "2026-09-03T12:00:00.000Z", 5);
    for (const [reports, plan, usedPercent] of [
      [[stale, fresh], "Claude Max Subscription", 7],
      [[stale, newest], "Claude Team Subscription", 5],
      [[stale, fresh, newest], "Claude Max Subscription", 5],
    ] as const) {
      for (const order of reports.length === 2
        ? [reports, reports.toReversed()]
        : [
            [stale, fresh, newest],
            [stale, newest, fresh],
            [fresh, stale, newest],
            [fresh, newest, stale],
            [newest, stale, fresh],
            [newest, fresh, stale],
          ]) {
        const accounts = collectLimitAccounts(
          new Map(
            order.map((entry, index) => [
              EnvironmentId.make(`env-${index}`),
              { ...laptop, serverConfig: { providers: [entry] } },
            ]),
          ),
        );
        expect(accounts).toHaveLength(1);
        expect(accounts[0]?.plan).toBe(plan);
        expect(accounts[0]?.limits.windows[0]?.usedPercent).toBe(usedPercent);
      }
    }
  });

  it("merges OpenCode Go limits from machines with the same API key", () => {
    const go = provider({
      driver: ProviderDriverKind.make("opencode"),
      instanceId: ProviderInstanceId.make("opencode"),
      auth: { status: "authenticated" },
      usageLimits: {
        checkedAt,
        credentialFingerprint: "shared-go-key",
        windows: [{ ...window, id: "go_rolling", usedPercent: 3 }],
      },
    });
    const input = new Map([
      [EnvironmentId.make("env-a"), { ...laptop, serverConfig: { providers: [go] } }],
      [
        EnvironmentId.make("env-b"),
        {
          entry: { target: { label: "Desktop" } },
          serverConfig: {
            providers: [
              {
                ...go,
                usageLimits: {
                  ...go.usageLimits!,
                  checkedAt: "2026-09-03T11:30:00.000Z",
                  windows: [{ ...window, id: "go_rolling", usedPercent: 4 }],
                },
              },
            ],
          },
        },
      ],
    ]);
    const accounts = collectLimitAccounts(input);
    expect(accounts).toHaveLength(1);
    expect(accounts[0]?.environments).toEqual([
      { environmentId: "env-a", label: "Laptop" },
      { environmentId: "env-b", label: "Desktop" },
    ]);
    expect(collectLimitPools(accounts, now)[0]?.windows[0]?.members).toHaveLength(1);
    expect(accounts[0]?.limits.windows[0]?.usedPercent).toBe(4);

    const differentKey = {
      ...go,
      usageLimits: { ...go.usageLimits!, credentialFingerprint: "other-go-key" },
    };
    input.set(EnvironmentId.make("env-b"), {
      entry: { target: { label: "Desktop" } },
      serverConfig: { providers: [differentKey] },
    });
    expect(collectLimitAccounts(input)).toHaveLength(2);

    input.set(EnvironmentId.make("env-a"), {
      ...laptop,
      serverConfig: {
        providers: [{ ...go, auth: { status: "authenticated", email: "same@example.com" } }],
      },
    });
    input.set(EnvironmentId.make("env-b"), {
      entry: { target: { label: "Desktop" } },
      serverConfig: {
        providers: [
          { ...differentKey, auth: { status: "authenticated", email: "SAME@example.com" } },
        ],
      },
    });
    expect(collectLimitAccounts(input)).toHaveLength(1);
  });

  it("merges a local Antigravity login with its hub account by Google account fingerprint", () => {
    const antigravity = ProviderDriverKind.make("antigravity");
    const local = provider({
      driver: antigravity,
      instanceId: ProviderInstanceId.make("antigravity"),
      auth: { status: "authenticated" },
      usageLimits: {
        checkedAt,
        credentialFingerprint: "google-key",
        windows: [{ ...window, id: "gemini-weekly", usedPercent: 20 }],
      },
    });
    const hubAccount = {
      id: "antigravity-g@example.com.json",
      driver: antigravity,
      usageLimits: {
        checkedAt: "2026-09-03T11:30:00.000Z",
        credentialFingerprint: "google-key",
        windows: [{ ...window, id: "gemini-weekly", usedPercent: 30 }],
      },
    };
    const accounts = collectLimitAccounts(
      new Map([
        [
          EnvironmentId.make("env-a"),
          {
            ...laptop,
            serverConfig: {
              providers: [local],
              usageLimitSources: [{ ...source, accounts: [hubAccount] }],
            },
          },
        ],
      ]),
    );
    expect(accounts).toHaveLength(1);
    expect(accounts[0]?.limits.windows[0]?.usedPercent).toBe(30);
  });

  it("takes windows from a fresher hub read but credits and redeem from the native instance", () => {
    const native = provider({
      driver: claude,
      instanceId: ProviderInstanceId.make("claude"),
      auth: { status: "authenticated", email: "same@example.com" },
      usageLimits: {
        checkedAt,
        windows: [{ ...window, usedPercent: 40 }],
        resetCredits: { availableCount: 2 },
      },
    });
    const input = new Map([
      [
        EnvironmentId.make("env-a"),
        {
          ...laptop,
          serverConfig: {
            providers: [native],
            usageLimitSources: [
              {
                ...source,
                accounts: [
                  {
                    id: "claude-same@example.com.json",
                    driver: claude,
                    email: "same@example.com",
                    usageLimits: {
                      checkedAt: "2026-09-03T11:30:00.000Z",
                      windows: [{ ...window, usedPercent: 55 }],
                    },
                  },
                ],
              },
            ],
          },
        },
      ],
    ]);
    const [account] = collectLimitAccounts(input);
    expect(account?.limits.windows[0]?.usedPercent).toBe(55);
    expect(account?.limits.resetCredits?.availableCount).toBe(2);
    expect(account?.redeem).toEqual({ environmentId: "env-a", input: { instanceId: "claude" } });
    expect(account?.environments).toEqual([{ environmentId: "env-a", label: "Laptop" }]);
  });

  it("redeems through the hub when it holds a credit, even with a fresher native read", () => {
    const native = provider({
      driver: claude,
      instanceId: ProviderInstanceId.make("claude"),
      auth: { status: "authenticated", email: "same@example.com" },
      usageLimits: {
        checkedAt: "2026-09-03T11:30:00.000Z",
        windows: [{ ...window, usedPercent: 40 }],
        resetCredits: { availableCount: 3, nextCreditId: "native-credit" },
      },
    });
    const input = new Map([
      [
        EnvironmentId.make("env-a"),
        {
          ...laptop,
          serverConfig: {
            providers: [native],
            usageLimitSources: [
              {
                ...source,
                accounts: [
                  {
                    id: "claude-same@example.com.json",
                    driver: claude,
                    email: "same@example.com",
                    usageLimits: {
                      checkedAt,
                      windows: [{ ...window, usedPercent: 55 }],
                      resetCredits: { availableCount: 2, nextCreditId: "hub-credit" },
                    },
                  },
                ],
              },
            ],
          },
        },
      ],
    ]);
    const [account] = collectLimitAccounts(input);
    expect(account?.redeem).toEqual({
      environmentId: "env-a",
      input: { sourceId: "hub", accountId: "claude-same@example.com.json", creditId: "hub-credit" },
    });
    expect(account?.limits.resetCredits?.availableCount).toBe(3);
  });

  it("redeems on the environment whose snapshot supplied the credits on show", () => {
    const stale = provider({
      auth: { status: "authenticated", email: "same@example.com" },
      usageLimits: {
        checkedAt,
        windows: [window],
        resetCredits: { availableCount: 0 },
      },
    });
    const fresh = {
      ...stale,
      usageLimits: {
        checkedAt: "2026-09-03T11:30:00.000Z",
        windows: [window],
        resetCredits: { availableCount: 2 },
      },
    };
    const input = new Map([
      [EnvironmentId.make("env-a"), { ...laptop, serverConfig: { providers: [stale] } }],
      [
        EnvironmentId.make("env-b"),
        { entry: { target: { label: "Desktop" } }, serverConfig: { providers: [fresh] } },
      ],
    ]);
    const [account] = collectLimitAccounts(input);
    expect(account?.limits.resetCredits?.availableCount).toBe(2);
    expect(account?.redeem).toEqual({ environmentId: "env-b", input: { instanceId: "codex" } });
  });

  it("keeps distinct hub accounts redeemable through their own source", () => {
    const hubAccounts = ["first", "second"].map((id) => ({
      id,
      driver: ProviderDriverKind.make("codex"),
      email: `${id}@example.com`,
      usageLimits: {
        checkedAt,
        windows: [window],
        resetCredits: { availableCount: 2, nextCreditId: `${id}-credit` },
      },
    }));
    const input = new Map([
      [
        EnvironmentId.make("env-a"),
        {
          ...laptop,
          serverConfig: {
            providers: [],
            usageLimitSources: [{ ...source, accounts: hubAccounts }],
          },
        },
      ],
    ]);
    expect(collectLimitAccounts(input).map((account) => account.redeem)).toEqual(
      hubAccounts.map((account) => ({
        environmentId: "env-a",
        input: { sourceId: "hub", accountId: account.id, creditId: `${account.id}-credit` },
      })),
    );
  });

  it("does not give old credits the timestamp of a newer window-only read", () => {
    const snapshots = [
      { checkedAt, windows: [window], resetCredits: { availableCount: 2 } },
      { checkedAt: "2026-09-03T12:00:00.000Z", windows: [window] },
      {
        checkedAt: "2026-09-03T11:30:00.000Z",
        windows: [window],
        resetCredits: { availableCount: 1 },
      },
    ];
    const input = new Map(
      snapshots.map((usageLimits, i) => [
        EnvironmentId.make(`env-${i}`),
        {
          ...laptop,
          serverConfig: {
            providers: [
              provider({
                auth: { status: "authenticated", email: "same@example.com" },
                usageLimits,
              }),
            ],
          },
        },
      ]),
    );
    const [account] = collectLimitAccounts(input);
    expect(account?.limits.checkedAt).toBe("2026-09-03T12:00:00.000Z");
    expect(account?.limits.resetCredits?.availableCount).toBe(1);
    expect(account?.redeem?.environmentId).toBe("env-2");
  });

  it("keeps one email in two workspaces apart while merging each workspace's duplicates", () => {
    const login = (instanceId: string, workspaceId: string, usedPercent: number) =>
      provider({
        instanceId: ProviderInstanceId.make(instanceId),
        auth: { status: "authenticated", email: "same@example.com", workspaceId },
        usageLimits: { checkedAt, windows: [{ ...weekly, usedPercent }] },
      });
    const hubAccount = (id: string, workspaceId?: string) => ({
      id,
      driver: ProviderDriverKind.make("codex"),
      email: "same@example.com",
      ...(workspaceId ? { workspaceId } : {}),
      usageLimits: { checkedAt, windows: [{ ...weekly, usedPercent: 50 }] },
    });
    const input = new Map([
      [
        EnvironmentId.make("env-a"),
        {
          ...laptop,
          serverConfig: {
            providers: [login("business", "ws-business", 8), login("personal", "ws-plus", 26)],
            usageLimitSources: [
              { ...source, accounts: [hubAccount("plus.json", "ws-plus"), hubAccount("x.json")] },
            ],
          },
        },
      ],
      [
        EnvironmentId.make("env-b"),
        {
          entry: { target: { label: "Desktop" } },
          serverConfig: { providers: [login("personal", "ws-plus", 26)] },
        },
      ],
    ]);
    const accounts = collectLimitAccounts(input);
    expect(accounts.map((account) => account.key)).toEqual([
      "env-a:business",
      "env-a:personal",
      "env-a:hub:x.json",
    ]);
    expect(accounts[0]?.limits.windows[0]?.usedPercent).toBe(8);
    const withoutEmail = (id: string, workspaceId: string) => {
      const { email: _email, ...account } = hubAccount(id, workspaceId);
      return account;
    };
    const sameFile = new Map([
      [
        EnvironmentId.make("env-a"),
        {
          ...laptop,
          serverConfig: {
            providers: [],
            usageLimitSources: [{ ...source, accounts: [withoutEmail("a.json", "ws-1")] }],
          },
        },
      ],
      [
        EnvironmentId.make("env-b"),
        {
          ...laptop,
          serverConfig: {
            providers: [],
            usageLimitSources: [{ ...source, accounts: [withoutEmail("a.json", "ws-2")] }],
          },
        },
      ],
    ]);
    expect(collectLimitAccounts(sameFile).map((account) => account.key)).toEqual([
      "env-a:hub:a.json:ws-1",
      "env-b:hub:a.json:ws-2",
    ]);
    expect(accounts[1]?.environments.map((environment) => environment.label)).toEqual([
      "Laptop",
      "Desktop",
    ]);
  });

  it("joins a report without a workspace to the only workspace signed in with its email", () => {
    const native = provider({
      driver: claude,
      auth: { status: "authenticated", email: "same@example.com", workspaceId: "org-a" },
      usageLimits: { checkedAt, windows: [window] },
    });
    const hubAccount = {
      id: "claude.json",
      driver: claude,
      email: "same@example.com",
      usageLimits: { checkedAt, windows: [window] },
    };
    const withOther = (other: ServerProvider) =>
      new Map([
        [
          EnvironmentId.make("env-a"),
          {
            ...laptop,
            serverConfig: {
              providers: [native, other],
              usageLimitSources: [{ ...source, accounts: [hubAccount] }],
            },
          },
        ],
      ]);
    const unrelated = provider({ instanceId: ProviderInstanceId.make("codex-2") });
    expect(collectLimitAccounts(withOther(unrelated)).map((account) => account.key)).toEqual([
      "env-a:codex",
    ]);
    const unreadable = provider({
      ...native,
      instanceId: ProviderInstanceId.make("team"),
      auth: { ...native.auth, workspaceId: "org-b" },
      usageLimits: { checkedAt, windows: [], unavailable: { reason: "probeFailed" } },
    });
    expect(collectLimitAccounts(withOther(unreadable)).map((account) => account.key)).toEqual([
      "env-a:codex",
      "env-a:hub:claude.json",
    ]);
  });

  it.each([
    [
      "one remote hub under environment-local ids",
      "http://hub:8317",
      "laptop-hub",
      "http://hub:8317",
      1,
    ],
    ["two remote hubs under one id", "http://hub:8317", "hub", "http://hub-8317", 2],
    [
      "two remote hubs under paths of one origin",
      "https://proxy.example/team-a",
      "hub-b",
      "https://proxy.example/team-b",
      2,
    ],
    [
      "a shared IPv6 tailnet hub",
      "http://[fd7a:115c:a1e0::1]:8317",
      "hub",
      "http://[fd7a:115c:a1e0::1]:8317",
      1,
    ],
    [
      "each machine's own localhost hub",
      "http://localhost:8317",
      "hub",
      "http://localhost:8317",
      2,
    ],
    ["each machine's own IPv6 loopback hub", "http://[::1]:8317", "hub", "http://[::1]:8317", 2],
    [
      "each machine's own localhost subdomain hub",
      "http://hub.localhost:8317",
      "hub",
      "http://hub.localhost:8317",
      2,
    ],
    [
      "each machine's own trailing-dot localhost subdomain hub",
      "http://hub.localhost.:8317",
      "hub",
      "http://hub.localhost.:8317",
      2,
    ],
    [
      "each machine's own mapped IPv4 loopback hub",
      "http://[::ffff:7f00:1]:8317",
      "hub",
      "http://[::ffff:7f00:1]:8317",
      2,
    ],
    ["each machine's own wildcard hub", "http://0.0.0.0:8317", "hub", "http://0.0.0.0:8317", 2],
    ["hubs that report no endpoint", undefined, "hub", undefined, 2],
  ] as const)(
    "keeps email-less hub identity across environments: %s",
    (_, firstEndpoint, secondId, secondEndpoint, count) => {
      const seat = {
        id: "claude-team-seat.json",
        driver: claude,
        usageLimits: { checkedAt, windows: [window] },
      };
      const hubAt = (id: string, endpoint: string | undefined) => ({
        ...source,
        id: UsageLimitSourceId.make(id),
        ...(endpoint ? { origin: new URL(endpoint).origin, endpoint } : {}),
        accounts: [seat],
      });
      const input = new Map([
        [
          EnvironmentId.make("env-a"),
          {
            ...laptop,
            serverConfig: { providers: [], usageLimitSources: [hubAt("hub", firstEndpoint)] },
          },
        ],
        [
          EnvironmentId.make("env-b"),
          {
            entry: { target: { label: "Desktop" } },
            serverConfig: { providers: [], usageLimitSources: [hubAt(secondId, secondEndpoint)] },
          },
        ],
      ]);
      const accounts = collectLimitAccounts(input);
      expect(accounts).toHaveLength(count);
      expect(accounts[0]?.displayName).toBe("claude-team-seat");
    },
  );

  it("keeps public keys apart for different logins in one hub file", () => {
    const hubAt = (id: string, email: string, usedPercent: number) => ({
      ...source,
      id: UsageLimitSourceId.make(id),
      origin: "https://hub.test",
      endpoint: "https://hub.test",
      accounts: [
        {
          id: "seat.json",
          driver: claude,
          email,
          usageLimits: { checkedAt, windows: [{ ...window, usedPercent }] },
        },
      ],
    });
    const input = new Map([
      [
        EnvironmentId.make("env-a"),
        {
          ...laptop,
          serverConfig: {
            providers: [],
            usageLimitSources: [hubAt("first", "old@example.com", 10)],
          },
        },
      ],
      [
        EnvironmentId.make("env-b"),
        {
          entry: { target: { label: "Desktop" } },
          serverConfig: {
            providers: [],
            usageLimitSources: [hubAt("second", "new@example.com", 80)],
          },
        },
      ],
    ]);
    const accounts = collectLimitAccounts(input);
    expect(accounts.map((account) => account.key)).toEqual([
      "env-a:first:seat.json",
      "env-b:second:seat.json",
    ]);
    const columns = collectLimitPools(accounts, Date.parse(checkedAt))[0]?.windows[0]?.columns;
    expect(columns?.map((column) => [column.account.email, column.window?.usedPercent])).toEqual([
      ["new@example.com", 80],
      ["old@example.com", 10],
    ]);
  });

  it("labels a default-named instance merged with a hub account by e-mail, keeping a chosen name", () => {
    const native = provider({
      driver: claude,
      instanceId: ProviderInstanceId.make("claudeAgent"),
      displayName: "Claude",
      auth: { status: "authenticated", email: "a@example.com" },
      usageLimits: { checkedAt, windows: [window] },
    });
    const named = provider({
      driver: claude,
      instanceId: ProviderInstanceId.make("claude-work"),
      displayName: "Work",
      auth: { status: "authenticated", email: "b@example.com" },
      usageLimits: { checkedAt, windows: [window] },
    });
    const hubAccount = (email: string) => ({
      id: `claude-${email}.json`,
      driver: claude,
      email,
      usageLimits: { checkedAt, windows: [window] },
    });
    const input = new Map([
      [
        EnvironmentId.make("env-a"),
        {
          ...laptop,
          serverConfig: {
            providers: [native, named],
            usageLimitSources: [
              {
                ...source,
                accounts: [
                  hubAccount("a@example.com"),
                  hubAccount("b@example.com"),
                  hubAccount("c@example.com"),
                ],
              },
            ],
          },
        },
      ],
    ]);
    expect(
      collectLimitAccounts(input).map(({ displayName, email }) => ({ displayName, email })),
    ).toEqual([
      { displayName: null, email: "a@example.com" },
      { displayName: "Work", email: "b@example.com" },
      { displayName: null, email: "c@example.com" },
    ]);
  });

  it("pools Codex windows by kind, whichever slot reported them", () => {
    const codexAccount = (id: string, slots: readonly string[]) => ({
      id,
      driver: ProviderDriverKind.make("codex"),
      usageLimits: {
        checkedAt,
        windows: slots.map((slot) => ({ ...weekly, id: slot, usedPercent: 50 })),
      },
    });
    const pooled = (accounts: ReturnType<typeof codexAccount>[]) =>
      collectLimitPools(
        collectLimitAccounts(
          new Map([
            [
              EnvironmentId.make("env-a"),
              {
                ...laptop,
                serverConfig: { providers: [], usageLimitSources: [{ ...source, accounts }] },
              },
            ],
          ]),
        ),
        now,
      )[0]?.windows ?? [];
    for (const order of [
      [codexAccount("business", ["primary"]), codexAccount("plus", ["secondary"])],
      [codexAccount("plus", ["secondary"]), codexAccount("business", ["primary"])],
    ]) {
      const windows = pooled(order);
      expect(windows.map((window) => window.id)).toEqual(["weekly"]);
      expect(windows[0]?.members).toHaveLength(2);
    }
    expect(
      pooled([codexAccount("a", ["secondary"]), codexAccount("b", ["primary", "secondary"])]).map(
        (window) => window.id,
      ),
    ).toEqual(["weekly", "weekly:secondary"]);
  });

  it("weights pooled Codex quota and resets by each account's plan capacity", () => {
    const [pool] = collectLimitPools(
      collectLimitAccounts(
        new Map([
          [
            EnvironmentId.make("env-a"),
            {
              ...laptop,
              serverConfig: {
                providers: [],
                usageLimitSources: [
                  {
                    ...source,
                    accounts: [
                      ["pro", "ChatGPT Pro 200 Subscription", 100],
                      ["plus", "ChatGPT Plus Subscription", 0],
                    ].map(([id, plan, usedPercent]) => ({
                      id: String(id),
                      email: `${id}@example.com`,
                      driver: ProviderDriverKind.make("codex"),
                      plan: String(plan),
                      usageLimits: {
                        checkedAt,
                        windows: [{ ...weekly, id: "secondary", usedPercent: Number(usedPercent) }],
                      },
                    })),
                  },
                ],
              },
            },
          ],
        ]),
      ),
      now,
    );
    const [pooledWeekly] = pool?.windows ?? [];
    // Pro 20x holds 20 of the pool's 21 capacity parts.
    expect(pooledWeekly?.remainingPercent).toBe(5);
    expect(
      pooledWeekly?.resets.map(({ member, restoresPercent }) => [
        member.account.email,
        restoresPercent,
      ]),
    ).toContainEqual(["pro@example.com", 95]);
  });

  it("pools windows by id across accounts and orders resets by when they land", () => {
    const input = new Map([
      [
        EnvironmentId.make("env-a"),
        {
          ...laptop,
          serverConfig: {
            providers: [],
            usageLimitSources: [
              {
                ...source,
                accounts: [
                  {
                    id: "a",
                    driver: claude,
                    usageLimits: {
                      checkedAt,
                      windows: [
                        { ...window, usedPercent: 80, resetsAt: "2026-09-03T13:00:00.000Z" },
                        { ...weekly, usedPercent: 20 },
                      ],
                    },
                  },
                  {
                    id: "b",
                    driver: claude,
                    usageLimits: {
                      checkedAt,
                      windows: [{ ...window, usedPercent: 40 }],
                    },
                  },
                  {
                    id: "c",
                    driver: ProviderDriverKind.make("codex"),
                    usageLimits: { checkedAt, windows: [{ ...weekly, usedPercent: 50 }] },
                  },
                  {
                    id: "unsupported",
                    driver: claude,
                    usageLimits: {
                      checkedAt,
                      windows: [],
                      unavailable: { reason: "unsupported" as const },
                    },
                  },
                ],
              },
            ],
          },
        },
      ],
    ]);
    const pools = collectLimitPools(collectLimitAccounts(input), now);
    expect(pools.map((pool) => [pool.driver, pool.accounts.length])).toEqual([
      ["claudeAgent", 2],
      ["codex", 1],
    ]);
    const [session, week] = pools[0]!.windows;
    const untimed = collectLimitPools(
      collectLimitAccounts(input).map((account) =>
        account.key === "env-a:hub:b"
          ? {
              ...account,
              limits: {
                ...account.limits,
                windows: account.limits.windows.map((w) => ({ ...w, resetsAt: undefined })),
              },
            }
          : account,
      ),
      now,
    );
    expect(untimed[0]?.windows[0]?.pace).toBe("on");
    expect(session).toMatchObject({
      id: "five_hour",
      remainingPercent: 40,
      usedPercent: 60,
      pace: "under",
    });
    expect(
      session?.resets.map((reset) => [reset.member.account.key, reset.restoresPercent]),
    ).toEqual([
      ["env-a:hub:a", 40],
      ["env-a:hub:b", 20],
    ]);
    expect(week).toMatchObject({ id: "seven_day", remainingPercent: 80, members: [{}] });
    // Codex reports `primary` for both its five-hour and (on Go) monthly window.
    const mixed = collectLimitPools(
      [
        ...collectLimitAccounts(input),
        {
          key: "go",
          driver: claude,
          displayName: "Go",
          email: undefined,
          plan: undefined,
          accentColor: undefined,
          iconUrl: undefined,
          environments: [],
          sourceLabel: null,
          redeem: null,
          limits: {
            checkedAt,
            windows: [
              {
                id: "five_hour",
                kind: "monthly",
                label: "Monthly",
                usedPercent: 82,
                windowDurationMins: 30 * 24 * 60,
                resetsAt: "2026-09-14T12:00:00.000Z",
              },
            ],
          },
        },
      ],
      now,
    );
    expect(mixed[0]?.windows.map((window) => [window.kind, window.members.length])).toEqual([
      ["session", 2],
      ["weekly", 1],
      ["monthly", 1],
    ]);
    expect(session?.members.map((member) => member.account.key)).toEqual([
      "env-a:hub:a",
      "env-a:hub:b",
    ]);
    expect(pools[0]?.accounts.map((account) => account.key)).toEqual([
      "env-a:hub:a",
      "env-a:hub:b",
    ]);
  });
});

describe("pooled account columns", () => {
  const weekly = {
    ...window,
    id: "seven_day",
    kind: "weekly",
    label: "Weekly",
    windowDurationMins: 7 * 24 * 60,
  } as const;
  const account = (key: string, windows: LimitAccount["limits"]["windows"]): LimitAccount => ({
    key,
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: key,
    email: undefined,
    plan: undefined,
    accentColor: undefined,
    iconUrl: undefined,
    environments: [],
    sourceLabel: "Hub",
    redeem: null,
    limits: { checkedAt: "2026-09-03T11:00:00.000Z", windows },
  });
  const keys = (pool: ReturnType<typeof collectLimitPools>[number]) =>
    pool.windows.map((row) =>
      row.columns.map((member) => (member.window ? member.account.key : null)),
    );

  it.each([
    {
      reports: [
        [14, 14],
        [14, 14],
      ],
      ids: ["autoPercentUsed"],
      remaining: [86],
      label: null,
    },
    {
      reports: [
        [14, 14],
        [80, 70],
      ],
      ids: ["totalPercentUsed", "autoPercentUsed"],
      remaining: [53, 58],
      label: "Cursor Models",
    },
    {
      reports: [[undefined, 14]],
      ids: ["autoPercentUsed"],
      remaining: [86],
      label: "Cursor Models",
    },
    { reports: [[14, undefined]], ids: ["totalPercentUsed"], remaining: [86], label: null },
  ])("preserves Cursor totals and scope for $reports", ({ reports, ids, remaining, label }) => {
    const accounts = reports.map(([total, auto], index) => ({
      ...account(String(index), [
        ...(total === undefined ? [] : [{ ...weekly, id: "totalPercentUsed", usedPercent: total }]),
        ...(auto === undefined ? [] : [{ ...weekly, id: "autoPercentUsed", usedPercent: auto }]),
      ]),
      driver: ProviderDriverKind.make("cursor"),
    }));
    const pool = collectLimitPools(accounts, now)[0]!;
    const visible = displayLimitWindows(pool);
    expect(visible.map((window) => window.id)).toEqual(ids);
    expect(visible.map((window) => window.remainingPercent)).toEqual(remaining);
    expect(cursorUsageWindowDetails(ids.at(-1)!, pool)?.label).toBe(label);
  });

  // regression: #20349 sessions stay visible while the weekly quota is exhausted
  it.each([
    ["claudeAgent", "13:00", 40, "14:00", 100],
    ["codex", "14:00", 100, "14:00", 100],
    ["claudeAgent", "15:00", 100, "15:00", 100],
    ["codex", "15:00", 40, "14:00", 60],
  ] as const)(
    "%s session resetting at %s with %i percent spent becomes usable at %s with %i percent restored",
    (driver, sessionReset, usedPercent, usableAt, restoresPercent) => {
      const at = (time: string) => `2026-09-03T${time}:00.000Z`;
      const a = {
        ...account("a", [
          {
            ...window,
            id: driver === "codex" ? "primary" : window.id,
            usedPercent,
            resetsAt: at(sessionReset),
          },
          {
            ...weekly,
            id: driver === "codex" ? "secondary" : weekly.id,
            usedPercent: 100,
            resetsAt: at("14:00"),
          },
        ]),
        driver: ProviderDriverKind.make(driver),
      };
      const [session] = collectLimitPools([a], now)[0]!.windows;
      expect.soft(session?.remainingPercent).toBe(0);
      expect(session?.resets[0]).toMatchObject({
        at: Date.parse(at(usableAt)),
        restoresPercent,
      });
    },
  );

  it("excludes weekly-blocked sessions from the pool without changing snapshots or model allowances", () => {
    const blocked = account("blocked", [
      window,
      { ...weekly, usedPercent: 100 },
      { ...weekly, id: "seven_day_fable", usedPercent: 20 },
    ]);
    const accounts = [
      blocked,
      account("available", [
        { ...window, usedPercent: 20 },
        { ...weekly, usedPercent: 99 },
        { ...weekly, id: "seven_day_fable", usedPercent: 40 },
      ]),
      { ...blocked, key: "cursor", driver: ProviderDriverKind.make("cursor") },
    ];
    const snapshot = structuredClone(accounts);
    const [claude, cursor] = collectLimitPools(accounts, now);
    expect.soft(claude?.windows.map((row) => row.remainingPercent)).toEqual([40, 1, 70]);
    expect.soft(cursor?.windows.map((row) => row.remainingPercent)).toEqual([60, 0, 80]);
    expect(accounts).toEqual(snapshot);
  });

  it("keeps session columns across rows with opposite reset and usage orders", () => {
    const accounts = [
      account("a", [
        { ...weekly, usedPercent: 80, resetsAt: "2026-09-05T12:00:00.000Z" },
        { ...window, usedPercent: 10, resetsAt: "2026-09-03T15:00:00.000Z" },
      ]),
      account("b", [
        { ...weekly, usedPercent: 20, resetsAt: "2026-09-06T12:00:00.000Z" },
        { ...window, usedPercent: 90, resetsAt: "2026-09-03T13:00:00.000Z" },
      ]),
    ];
    const [pool] = collectLimitPools(accounts, now);
    expect(pool!.accounts.map((account) => account.key)).toEqual(["b", "a"]);
    expect(keys(pool!)).toEqual([
      ["b", "a"],
      ["b", "a"],
    ]);
    expect(pool!.windows[1]!.resets.map((reset) => reset.member.account.key)).toEqual(["a", "b"]);
    expect(pool!.windows[1]!.remainingPercent).toBe(50);
    expect(keys(collectLimitPools(accounts.toReversed(), now)[0]!)).toEqual(keys(pool!));
  });

  it.each([undefined, "invalid", "2026-09-03T11:30:00.000Z"])(
    "keeps blocked sessions empty without predicting a refill from a missing or stale clock (%s)",
    (resetsAt) => {
      const [pool] = collectLimitPools(
        [
          account("session-clock", [
            { ...window, resetsAt },
            { ...weekly, usedPercent: 100 },
          ]),
          account("weekly-clock", [window, { ...weekly, usedPercent: 100, resetsAt }]),
        ],
        now,
      );
      expect(pool!.windows[0]).toMatchObject({ remainingPercent: 0, pace: null, resets: [] });
      expect(pool!.windows[0]!.columns.map((column) => column.window?.resetsAt)).toEqual([
        undefined,
        undefined,
      ]);
    },
  );

  it("orders by usable session refill and clears suppression after a fresh weekly reading", () => {
    const blocked = account("blocked", [
      { ...window, resetsAt: "2026-09-03T13:00:00.000Z" },
      { ...weekly, usedPercent: 100, resetsAt: "2026-09-03T15:00:00.000Z" },
    ]);
    const available = account("available", [window]);
    const [before] = collectLimitPools([blocked, available], now);
    expect(before!.accounts.map((account) => account.key)).toEqual(["available", "blocked"]);
    expect(before!.windows[0]!.remainingPercent).toBe(30);
    const refreshed = {
      ...blocked,
      limits: {
        checkedAt: "2026-09-03T12:00:00.000Z",
        windows: [blocked.limits.windows[0]!, { ...weekly, usedPercent: 10 }],
      },
    };
    const [after] = collectLimitPools([refreshed, available], now);
    expect(after!.accounts.map((account) => account.key)).toEqual(["blocked", "available"]);
    expect(after!.windows[0]!.remainingPercent).toBe(60);
    expect(after!.windows[0]!.resets[0]).toMatchObject({
      at: Date.parse("2026-09-03T13:00:00.000Z"),
      restoresPercent: 20,
    });
  });

  it("preserves gaps without counting missing windows toward pooled quota", () => {
    const [pool] = collectLimitPools(
      [
        account("a", [window]),
        account("b", [
          { ...window, resetsAt: "2026-09-03T15:00:00.000Z" },
          { ...weekly, usedPercent: 80 },
        ]),
        account("c", [weekly]),
      ],
      now,
    );
    expect(keys(pool!)).toEqual([
      ["a", "b", null],
      [null, "b", "c"],
    ]);
    expect(pool!.windows[1]!.members.map((member) => member.account.key)).toEqual(["b", "c"]);
    expect(pool!.windows[1]!.remainingPercent).toBe(40);
    expect(pool!.windows[1]!.resets.map((reset) => reset.restoresPercent)).toEqual([40, 20]);
  });

  it("falls back to weekly resets when no account reports a session", () => {
    const [pool] = collectLimitPools(
      [
        account("a", [{ ...weekly, resetsAt: "2026-09-06T12:00:00.000Z" }]),
        account("b", [{ ...weekly, resetsAt: "2026-09-05T12:00:00.000Z" }]),
      ],
      now,
    );
    expect(keys(pool!)).toEqual([["b", "a"]]);
  });
});

describe("/usage-limits", () => {
  const limits = { checkedAt: "2026-09-03T11:00:00.000Z", windows: [window] };
  const selected = provider({
    usageLimits: limits,
    auth: { status: "authenticated", email: "same@example.com" },
  });
  const sources = [
    {
      id: UsageLimitSourceId.make("hub"),
      kind: "cliproxy" as const,
      label: "Accounts",
      checkedAt: limits.checkedAt,
      accounts: [
        {
          id: "duplicate",
          driver: selected.driver,
          email: "SAME@example.com",
          usageLimits: limits,
        },
        { id: "oss", driver: selected.driver, plan: "Codex OSS", usageLimits: limits },
        { id: "other-provider", driver: ProviderDriverKind.make("claude"), usageLimits: limits },
      ],
    },
  ];

  it("uses hub credit balances and redemption targets in the composer, including native duplicates", () => {
    const hubs = sources.map((source) => ({
      ...source,
      accounts: source.accounts.map((account) => ({
        ...account,
        usageLimits: {
          ...account.usageLimits,
          resetCredits: { availableCount: 2, nextCreditId: `${account.id}-credit` },
        },
      })),
    }));
    const report = collectProviderUsageLimits(selected.instanceId, [selected], hubs, now);
    expect(report?.accounts[0]?.limits.resetCredits?.availableCount).toBe(2);
    expect(report?.accounts[0]?.resetCreditInput).toEqual({
      sourceId: "hub",
      accountId: "duplicate",
      creditId: "duplicate-credit",
    });
    expect(report?.accounts.find((account) => account.id === "hub:oss")?.resetCreditInput).toEqual({
      sourceId: "hub",
      accountId: "oss",
      creditId: "oss-credit",
    });
  });

  it("gives a hub credit to no native row when its email is signed in to two workspaces", () => {
    const workspaces = ["ws-a", "ws-b"].map((workspaceId) =>
      provider({
        instanceId: ProviderInstanceId.make(workspaceId),
        usageLimits: limits,
        auth: { status: "authenticated", email: "same@example.com", workspaceId },
      }),
    );
    const hub = [
      {
        ...sources[0]!,
        accounts: [
          {
            id: "duplicate",
            driver: selected.driver,
            email: "same@example.com",
            usageLimits: { ...limits, resetCredits: { availableCount: 2, nextCreditId: "c" } },
          },
        ],
      },
    ];
    const report = collectProviderUsageLimits(workspaces[0]!.instanceId, workspaces, hub, now);
    expect(report?.accounts.map((account) => account.resetCreditInput)).toEqual([
      { instanceId: "ws-a" },
      { instanceId: "ws-b" },
      { sourceId: "hub", accountId: "duplicate", creditId: "c" },
    ]);
  });

  it("redeems a native duplicate through the hub even when the native snapshot is fresher", () => {
    const fresher = provider({
      usageLimits: {
        checkedAt: "2026-09-03T11:30:00.000Z",
        windows: [window],
        resetCredits: { availableCount: 3, nextCreditId: "native-credit" },
      },
      auth: { status: "authenticated", email: "same@example.com" },
    });
    const stale = [
      {
        id: UsageLimitSourceId.make("hub"),
        kind: "cliproxy" as const,
        label: "Accounts",
        checkedAt: limits.checkedAt,
        accounts: [
          {
            id: "duplicate",
            driver: fresher.driver,
            email: "SAME@example.com",
            usageLimits: {
              ...limits,
              resetCredits: { availableCount: 2, nextCreditId: "hub-credit" },
            },
          },
        ],
      },
    ];
    const report = collectProviderUsageLimits(fresher.instanceId, [fresher], stale, now);
    expect(report?.accounts[0]?.resetCreditInput).toEqual({
      sourceId: "hub",
      accountId: "duplicate",
      creditId: "hub-credit",
    });
    expect(report?.accounts[0]?.limits.resetCredits?.availableCount).toBe(3);

    // Newer zero or missing-ID hub balance invalidates older hub targets across Codex and generic ACP in all 6 hub orders.
    const permutations3 = <T>(items: readonly [T, T, T]): ReadonlyArray<readonly [T, T, T]> => [
      [items[0], items[1], items[2]],
      [items[0], items[2], items[1]],
      [items[1], items[0], items[2]],
      [items[1], items[2], items[0]],
      [items[2], items[0], items[1]],
      [items[2], items[1], items[0]],
    ];
    for (const providerSpec of [
      {
        driver: ProviderDriverKind.make("codex"),
        instanceId: ProviderInstanceId.make("codex"),
        usageProviderKind: undefined,
      },
      {
        driver: ProviderDriverKind.make("acpRegistry"),
        instanceId: ProviderInstanceId.make("acpRegistry_other"),
        usageProviderKind: "acpRegistry" as const,
      },
    ]) {
      for (const nativeCheckedAt of ["2026-09-03T11:40:00.000Z", "2026-09-03T11:55:00.000Z"]) {
        const nativeAcct = provider({
          driver: providerSpec.driver,
          instanceId: providerSpec.instanceId,
          ...(providerSpec.usageProviderKind
            ? { usageProviderKind: providerSpec.usageProviderKind }
            : {}),
          auth: { status: "authenticated", email: "same@example.com" },
          usageLimits: {
            checkedAt: nativeCheckedAt,
            windows: [window],
            resetCredits: { availableCount: 2 },
          },
        });
        const olderHub = {
          id: UsageLimitSourceId.make("hub-old"),
          kind: "cliproxy" as const,
          label: "Hub Old",
          checkedAt: "2026-09-03T11:30:00.000Z",
          accounts: [
            {
              id: "acct-old",
              driver: providerSpec.driver,
              ...(providerSpec.usageProviderKind
                ? { usageProviderKind: providerSpec.usageProviderKind }
                : {}),
              email: "same@example.com",
              usageLimits: {
                checkedAt: "2026-09-03T11:30:00.000Z",
                windows: [window],
                resetCredits: { availableCount: 1, nextCreditId: "old-hub-credit" },
              },
            },
          ],
        };
        const omittedHub = {
          id: UsageLimitSourceId.make("hub-omitted"),
          kind: "cliproxy" as const,
          label: "Hub Omitted",
          checkedAt: "2026-09-03T11:59:00.000Z",
          accounts: [
            {
              id: "acct-omitted",
              driver: providerSpec.driver,
              ...(providerSpec.usageProviderKind
                ? { usageProviderKind: providerSpec.usageProviderKind }
                : {}),
              email: "same@example.com",
              usageLimits: {
                checkedAt: "2026-09-03T11:59:00.000Z",
                windows: [window],
              },
            },
          ],
        };

        for (const newerBalance of [
          { availableCount: 0 },
          { availableCount: 0, nextCreditId: "zero-hub-credit" },
          { availableCount: 2 },
        ]) {
          const newerHub = {
            id: UsageLimitSourceId.make("hub-new"),
            kind: "cliproxy" as const,
            label: "Hub New",
            checkedAt: "2026-09-03T11:50:00.000Z",
            accounts: [
              {
                id: "acct-new",
                driver: providerSpec.driver,
                ...(providerSpec.usageProviderKind
                  ? { usageProviderKind: providerSpec.usageProviderKind }
                  : {}),
                email: "same@example.com",
                usageLimits: {
                  checkedAt: "2026-09-03T11:50:00.000Z",
                  windows: [window],
                  resetCredits: newerBalance,
                },
              },
            ],
          };
          for (const orderedSources of permutations3([olderHub, newerHub, omittedHub])) {
            const nonDevinReport = collectProviderUsageLimits(
              nativeAcct.instanceId,
              [nativeAcct],
              orderedSources,
              now,
            );
            expect(nonDevinReport?.accounts[0]?.resetCreditInput).toEqual({
              instanceId: nativeAcct.instanceId,
            });
            const pooled = collectLimitAccounts(
              new Map([
                [
                  EnvironmentId.make("env-a"),
                  {
                    entry: { target: { label: "Local" } },
                    serverConfig: { providers: [nativeAcct], usageLimitSources: orderedSources },
                  },
                ],
              ]),
              now,
            );
            expect(pooled).toHaveLength(1);
            expect(pooled[0]?.redeem?.input).toEqual({ instanceId: nativeAcct.instanceId });
          }
        }

        // Omitted balance on a newer hub alone does not invalidate a positive redeemable hub target.
        const positiveNewerHub = {
          id: UsageLimitSourceId.make("hub-pos"),
          kind: "cliproxy" as const,
          label: "Hub Pos",
          checkedAt: "2026-09-03T11:50:00.000Z",
          accounts: [
            {
              id: "acct-pos",
              driver: providerSpec.driver,
              ...(providerSpec.usageProviderKind
                ? { usageProviderKind: providerSpec.usageProviderKind }
                : {}),
              email: "same@example.com",
              usageLimits: {
                checkedAt: "2026-09-03T11:50:00.000Z",
                windows: [window],
                resetCredits: { availableCount: 3, nextCreditId: "pos-hub-credit" },
              },
            },
          ],
        };
        for (const orderedSources of permutations3([olderHub, positiveNewerHub, omittedHub])) {
          const posReport = collectProviderUsageLimits(
            nativeAcct.instanceId,
            [nativeAcct],
            orderedSources,
            now,
          );
          expect(posReport?.accounts[0]?.resetCreditInput).toEqual({
            sourceId: "hub-pos",
            accountId: "acct-pos",
            creditId: "pos-hub-credit",
          });
          const pooledPos = collectLimitAccounts(
            new Map([
              [
                EnvironmentId.make("env-a"),
                {
                  entry: { target: { label: "Local" } },
                  serverConfig: { providers: [nativeAcct], usageLimitSources: orderedSources },
                },
              ],
            ]),
            now,
          );
          expect(pooledPos[0]?.redeem?.input).toEqual({
            sourceId: "hub-pos",
            accountId: "acct-pos",
            creditId: "pos-hub-credit",
          });
        }
      }

      // Fresher native explicit zero overrides displayed balance to 0 and does not redeem an older hub target.
      const nativeZero = provider({
        driver: providerSpec.driver,
        instanceId: providerSpec.instanceId,
        ...(providerSpec.usageProviderKind
          ? { usageProviderKind: providerSpec.usageProviderKind }
          : {}),
        auth: { status: "authenticated", email: "same@example.com" },
        usageLimits: {
          checkedAt: "2026-09-03T11:55:00.000Z",
          windows: [window],
          resetCredits: { availableCount: 0 },
        },
      });
      const olderPositiveHub = [
        {
          id: UsageLimitSourceId.make("hub-old"),
          kind: "cliproxy" as const,
          label: "Hub Old",
          checkedAt: "2026-09-03T11:30:00.000Z",
          accounts: [
            {
              id: "acct-old",
              driver: providerSpec.driver,
              ...(providerSpec.usageProviderKind
                ? { usageProviderKind: providerSpec.usageProviderKind }
                : {}),
              email: "same@example.com",
              usageLimits: {
                checkedAt: "2026-09-03T11:30:00.000Z",
                windows: [window],
                resetCredits: { availableCount: 1, nextCreditId: "old-hub-credit" },
              },
            },
          ],
        },
      ];
      const zeroNativeReport = collectProviderUsageLimits(
        nativeZero.instanceId,
        [nativeZero],
        olderPositiveHub,
        now,
      );
      expect(zeroNativeReport?.accounts[0]?.limits.resetCredits?.availableCount).toBe(0);
      expect(zeroNativeReport?.accounts[0]?.resetCreditInput).toEqual({
        instanceId: nativeZero.instanceId,
      });
      const zeroNativePool = collectLimitAccounts(
        new Map([
          [
            EnvironmentId.make("env-a"),
            {
              entry: { target: { label: "Local" } },
              serverConfig: { providers: [nativeZero], usageLimitSources: olderPositiveHub },
            },
          ],
        ]),
        now,
      );
      expect(zeroNativePool[0]?.limits.resetCredits?.availableCount).toBe(0);
      expect(zeroNativePool[0]?.redeem?.input).toEqual({ instanceId: nativeZero.instanceId });
    }
  });

  it("labels hub rows by account id without .json", () => {
    const hub = [
      {
        ...sources[0]!,
        label: "CLIProxyAPI",
        accounts: [
          {
            id: "claude-b@example.com.json",
            driver: selected.driver,
            email: "b@example.com",
            usageLimits: limits,
          },
          { id: "team-seat.json", driver: selected.driver, usageLimits: limits },
        ],
      },
    ];
    const report = collectProviderUsageLimits(selected.instanceId, [selected], hub, now);
    expect(
      report?.accounts.filter((account) => account.sourceLabel).map((account) => account.label),
    ).toEqual(["CLIProxyAPI · claude-b@example.com", "CLIProxyAPI · team-seat"]);
  });

  it("keeps unidentified custom instances separate, filtering by driver", () => {
    const report = collectProviderUsageLimits(
      selected.instanceId,
      [
        selected,
        provider({
          instanceId: ProviderInstanceId.make("codex-work"),
          displayName: "Work",
          usageLimits: { ...limits, resetCredits: { availableCount: 2 } },
        }),
        provider({
          driver: ProviderDriverKind.make("claude"),
          instanceId: ProviderInstanceId.make("claude"),
          usageLimits: limits,
        }),
      ],
      sources,
      now,
    );
    expect(report?.createdAt).toBe("2026-09-03T12:00:00.000Z");
    expect(report?.accounts.map((account) => account.id)).toEqual([
      "codex",
      "codex-work",
      "hub:oss",
    ]);
    expect(report?.accounts[0]).toMatchObject({
      instanceId: selected.instanceId,
      email: selected.auth.email,
    });
    expect(report?.accounts[1]).toMatchObject({
      displayName: "Work",
      limits: { resetCredits: { availableCount: 2 } },
    });
    expect(report?.accounts[2]).toMatchObject({
      label: "Accounts · oss",
      sourceLabel: "CLI Proxy",
      plan: "Codex OSS",
    });
    expect(report?.notices).toEqual([]);
  });

  it("keeps the freshest usable native duplicate and the freshest native credits in either order", () => {
    const failed = provider({
      auth: selected.auth,
      usageLimits: {
        ...limits,
        checkedAt: "2026-09-03T11:40:00.000Z",
        unavailable: { reason: "probeFailed" },
      },
    });
    const credited = provider({
      instanceId: ProviderInstanceId.make("codex-credit"),
      auth: selected.auth,
      usageLimits: {
        checkedAt: "2026-09-03T11:20:00.000Z",
        windows: [{ ...window, usedPercent: 50 }],
        resetCredits: { availableCount: 2 },
      },
    });
    const staleCredit = provider({
      ...credited,
      instanceId: ProviderInstanceId.make("codex-stale-credit"),
      usageLimits: { ...limits, resetCredits: { availableCount: 3 } },
    });
    const freshest = provider({
      instanceId: ProviderInstanceId.make("codex-fresh"),
      auth: selected.auth,
      usageLimits: {
        checkedAt: "2026-09-03T11:30:00.000Z",
        windows: [{ ...window, usedPercent: 55 }],
      },
    });
    const duplicates = [failed, staleCredit, credited, freshest];
    for (const providers of [duplicates, duplicates.toReversed()]) {
      const report = collectProviderUsageLimits(failed.instanceId, providers, sources, now);
      expect(report?.accounts.map((account) => account.id)).toEqual(["codex-fresh", "hub:oss"]);
      expect(report?.accounts[0]).toMatchObject({
        limits: {
          checkedAt: "2026-09-03T11:30:00.000Z",
          windows: [{ usedPercent: 55 }],
          resetCredits: { availableCount: 2 },
        },
        resetCreditInput: { instanceId: "codex-credit" },
      });
      expect(report?.accounts[0]?.limits.unavailable).toBeUndefined();
    }
  });

  it("merges native workspace duplicates only while the workspace evidence is unambiguous", () => {
    const known = provider({
      ...selected,
      instanceId: ProviderInstanceId.make("workspace-a"),
      auth: { ...selected.auth, workspaceId: "ws-a" },
    });
    const fresh = provider({
      ...known,
      instanceId: ProviderInstanceId.make("workspace-a-fresh"),
      usageLimits: { ...limits, checkedAt: "2026-09-03T11:30:00.000Z" },
    });
    const natives = [known, fresh, selected];
    expect(
      collectProviderUsageLimits(selected.instanceId, natives, [], now)?.accounts.map(
        (account) => account.id,
      ),
    ).toEqual(["workspace-a-fresh"]);

    const unreadable = provider({
      instanceId: ProviderInstanceId.make("workspace-b"),
      auth: { ...selected.auth, workspaceId: "ws-b" },
    });
    expect(
      collectProviderUsageLimits(
        selected.instanceId,
        [...natives, unreadable],
        [],
        now,
      )?.accounts.map((account) => account.id),
    ).toEqual(["workspace-a-fresh", "codex"]);
    expect(
      collectProviderUsageLimits(
        selected.instanceId,
        [...natives, { ...unreadable, usageLimits: limits }],
        [],
        now,
      )?.accounts.map((account) => account.id),
    ).toEqual(["workspace-a-fresh", "codex", "workspace-b"]);
  });

  it("supports a source-only provider and keeps duplicates when the native probe failed", () => {
    expect(
      collectProviderUsageLimits(selected.instanceId, [provider({})], sources, now)?.accounts.map(
        (account) => account.id,
      ),
    ).toEqual(["hub:duplicate", "hub:oss"]);
    const failed = provider({ usageLimits: { ...limits, unavailable: { reason: "probeFailed" } } });
    expect(
      collectProviderUsageLimits(selected.instanceId, [failed], sources, now)?.accounts.map(
        (account) => account.id,
      ),
    ).toEqual(["codex", "hub:duplicate", "hub:oss"]);
    expect(collectProviderUsageLimits(selected.instanceId, [provider({})], [], now)).toBeNull();
    expect(
      collectProviderUsageLimits(
        selected.instanceId,
        [provider({ enabled: false, usageLimits: limits })],
        [],
        now,
      ),
    ).toBeNull();
  });

  it("surfaces source errors only for sources that carry the selected driver", () => {
    const failing = { ...sources[0]!, error: "token expired" };
    expect(
      collectProviderUsageLimits(selected.instanceId, [selected], [failing], now)?.notices,
    ).toEqual(["Accounts: token expired"]);
    const claudeOnly = { ...failing, accounts: failing.accounts.slice(2) };
    expect(
      collectProviderUsageLimits(selected.instanceId, [selected], [claudeOnly], now)?.notices,
    ).toEqual([]);
    const unreadable = { ...failing, accounts: [] };
    expect(
      collectProviderUsageLimits(selected.instanceId, [selected], [unreadable], now)?.notices,
    ).toEqual(["Accounts: token expired"]);
    const sourceOnly = collectProviderUsageLimits(
      selected.instanceId,
      [provider({})],
      [unreadable],
      now,
    );
    expect(sourceOnly?.accounts).toEqual([]);
    expect(sourceOnly?.notices).toEqual(["Accounts: token expired"]);
  });

  it("advertises global and workspace commands only for providers present in Limits", () => {
    const withWorkspace = provider({
      workspaceSnapshots: [
        { cwd: "/tmp/project", checkedAt: limits.checkedAt, slashCommands: [], skills: [] },
      ],
    });
    const [supported] = withUsageLimitsCommands([withWorkspace], sources);
    expect(supported?.slashCommands.map((command) => command.name)).toEqual(["usage-limits"]);
    expect(
      supported?.workspaceSnapshots?.[0]?.slashCommands.map((command) => command.name),
    ).toEqual(["usage-limits"]);
    expect(withUsageLimitsCommands([withWorkspace], [])[0]?.slashCommands).toEqual([]);
    const ownCommand = provider({
      slashCommands: [{ name: "usage-limits", description: "Provider's own" }],
    });
    expect(withUsageLimitsCommands([ownCommand], [])[0]?.slashCommands).toEqual([
      { name: "usage-limits", description: "Provider's own" },
    ]);
    const unreadable = { ...sources[0]!, accounts: [], error: "token expired" };
    expect(
      withUsageLimitsCommands([withWorkspace], [unreadable])[0]?.slashCommands.map(
        (command) => command.name,
      ),
    ).toEqual(["usage-limits"]);
    expect(
      withUsageLimitsCommands([selected], [])[0]?.slashCommands.map((command) => command.name),
    ).toEqual(["usage-limits"]);
    const unrelated = provider({ driver: ProviderDriverKind.make("claudeAgent") });
    const disabled = provider({ ...unrelated, enabled: false, usageLimits: limits });
    const mixed = withUsageLimitsCommands([selected, withWorkspace, unrelated, disabled], []);
    expect(mixed.map((entry) => entry.slashCommands.map((command) => command.name))).toEqual([
      ["usage-limits"],
      ["usage-limits"],
      [],
      [],
    ]);
    expect(mixed[2]).toBe(unrelated);
    expect(mixed[3]).toBe(disabled);
  });
});

describe("sameUsageLimitCommandCoverage", () => {
  const codexAccount = {
    id: "a",
    driver: ProviderDriverKind.make("codex"),
    usageLimits: { checkedAt: "2026-09-03T11:00:00.000Z", windows: [] },
  };
  const base = {
    id: UsageLimitSourceId.make("hub"),
    kind: "cliproxy" as const,
    label: "Accounts",
    checkedAt: "2026-09-03T11:00:00.000Z",
  };
  it("ignores quota movement but not the drivers offered the command", () => {
    const withCodex = [{ ...base, accounts: [codexAccount] }];
    const withCodexLater = [
      {
        ...base,
        accounts: [
          {
            ...codexAccount,
            usageLimits: { ...codexAccount.usageLimits, checkedAt: "2026-09-03T12:00:00.000Z" },
          },
        ],
      },
    ];
    expect(sameUsageLimitCommandCoverage(withCodex, withCodexLater)).toBe(true);
    expect(sameUsageLimitCommandCoverage(withCodex, [{ ...base, accounts: [] }])).toBe(false);
  });
  it("treats a failed read as a change in coverage, in both directions", () => {
    const empty = [{ ...base, accounts: [] }];
    const failed = [{ ...base, accounts: [], error: "token expired" }];
    expect(sameUsageLimitCommandCoverage(empty, failed)).toBe(false);
    expect(sameUsageLimitCommandCoverage(failed, empty)).toBe(false);
    expect(
      sameUsageLimitCommandCoverage(failed, [{ ...base, accounts: [], error: "still down" }]),
    ).toBe(true);
  });
});

describe("external usage settings", () => {
  it("deduplicates destinations across accounts and environments without inventing quota pools", () => {
    const managed = provider({
      usageLimits: {
        checkedAt: "2026-09-03T11:00:00.000Z",
        windows: [],
        unavailable: { reason: "unsupported", message: "Track usage in ChatGPT." },
        externalUsage: { label: "ChatGPT usage", url: "https://chatgpt.com/#settings/Usage" },
      },
    });
    const presentations = new Map([
      [
        EnvironmentId.make("a"),
        {
          entry: { target: { label: "A" } },
          serverConfig: {
            providers: [managed, { ...managed, instanceId: ProviderInstanceId.make("personal") }],
          },
        },
      ],
      [
        EnvironmentId.make("b"),
        { entry: { target: { label: "B" } }, serverConfig: { providers: [managed] } },
      ],
    ]);
    expect(collectExternalUsageLinks(presentations)).toEqual([
      {
        ...managed.usageLimits!.externalUsage,
        message: "Track usage in ChatGPT.",
        accounts: [`${managed.instanceId} on A`, "personal on A", `${managed.instanceId} on B`],
      },
    ]);
    expect(collectLimitAccounts(presentations)).toEqual([]);
    expect(collectLimitNotices(presentations)).toEqual([]);
  });

  it("shows a notice once when environments with one label report the same failure", () => {
    const failing = provider({
      usageLimits: {
        checkedAt: "2026-09-03T11:00:00.000Z",
        windows: [],
        unavailable: { reason: "probeFailed" },
      },
    });
    const host = { entry: { target: { label: "Host" } }, serverConfig: { providers: [failing] } };
    const presentations = new Map([
      [EnvironmentId.make("a"), host],
      [EnvironmentId.make("b"), host],
      [EnvironmentId.make("c"), host],
    ]);
    expect(collectLimitNotices(presentations)).toEqual(["Host · codex: Could not read limits."]);
  });
});

describe("ChatGPT sharing presentation", () => {
  it("requires verified sharing metadata rather than the Codex driver or login type", () => {
    const codex = provider({ auth: { status: "authenticated", type: "chatgpt" } });
    expect(usesChatGptSharing(codex)).toBe(false);
    expect(
      usesChatGptSharing({ ...codex, auth: { ...codex.auth, subscriptionSharing: true } }),
    ).toBe(true);
    expect(
      usesChatGptSharing({
        ...codex,
        auth: { status: "unauthenticated", subscriptionSharing: true },
      }),
    ).toBe(false);
  });
});

describe("usage limit circuit breaker", () => {
  const devin = ProviderInstanceId.make("acpRegistry_devin");
  const codex = ProviderInstanceId.make("codex");
  const resetAt = "2026-09-03T14:00:00.000Z";

  it("records an instance-scoped failure when no model or bucket is given", () => {
    const breaker = createUsageLimitCircuitBreaker();
    expect(breaker.recordFailure({ instanceId: devin, resetAt, nowMs: now })).toBe(true);
    const failure = breaker.getActiveFailure({
      instanceId: devin,
      model: "swe-2-high",
      nowMs: now,
    });
    expect(failure).toMatchObject({ scopeKey: USAGE_LIMIT_INSTANCE_SCOPE, resetAt });
    expect(breaker.getInstanceFailures(devin, now)).toEqual([failure]);
    expect(breaker.getActiveFailure({ instanceId: codex, nowMs: now })).toBeUndefined();
    expect(breaker.getInstanceFailures(codex, now)).toEqual([]);
  });

  it("scopes model failures to that model only", () => {
    const breaker = createUsageLimitCircuitBreaker();
    breaker.recordFailure({ instanceId: devin, model: "swe-2-high", resetAt, nowMs: now });
    expect(
      breaker.getActiveFailure({ instanceId: devin, model: "swe-2-high", nowMs: now }),
    ).toBeDefined();
    expect(
      breaker.getActiveFailure({ instanceId: devin, model: "swe-1.6", nowMs: now }),
    ).toBeUndefined();
    expect(breaker.getInstanceFailures(devin, now).map((entry) => entry.scopeKey)).toEqual([
      "model:swe-2-high",
    ]);
  });

  it("rejects failures without a usable reset time and keeps the later reset", () => {
    const breaker = createUsageLimitCircuitBreaker();
    for (const reset of [undefined, null, "", "not-a-date", "2026-09-03T10:00:00.000Z"]) {
      expect(breaker.recordFailure({ instanceId: devin, resetAt: reset, nowMs: now })).toBe(false);
    }
    expect(breaker.getInstanceFailures(devin, now)).toEqual([]);
    breaker.recordFailure({ instanceId: devin, resetAt, nowMs: now });
    breaker.recordFailure({ instanceId: devin, resetAt: "2026-09-03T13:00:00.000Z", nowMs: now });
    expect(breaker.getInstanceFailures(devin, now)[0]?.expiresAtMs).toBe(Date.parse(resetAt));
    breaker.recordFailure({ instanceId: devin, resetAt: "2026-09-03T15:00:00.000Z", nowMs: now });
    expect(breaker.getInstanceFailures(devin, now)[0]?.expiresAtMs).toBe(
      Date.parse("2026-09-03T15:00:00.000Z"),
    );
  });

  it("prunes expired failures on read", () => {
    const breaker = createUsageLimitCircuitBreaker();
    breaker.recordFailure({ instanceId: devin, resetAt, nowMs: now });
    const after = Date.parse(resetAt);
    expect(breaker.getInstanceFailures(devin, after)).toEqual([]);
    expect(breaker.getActiveFailure({ instanceId: devin, nowMs: after })).toBeUndefined();
  });

  it("notifies subscribers on record and expiry, and stops after unsubscribe", () => {
    const breaker = createUsageLimitCircuitBreaker();
    let calls = 0;
    const unsubscribe = breaker.subscribe(() => {
      calls += 1;
    });
    breaker.recordFailure({ instanceId: devin, resetAt, nowMs: now });
    expect(calls).toBe(1);
    // A shadowed record changes nothing and stays silent.
    breaker.recordFailure({ instanceId: devin, resetAt: "2026-09-03T13:00:00.000Z", nowMs: now });
    expect(calls).toBe(1);
    breaker.recordFailure({ instanceId: devin, resetAt: "2026-09-03T15:00:00.000Z", nowMs: now });
    expect(calls).toBe(2);
    breaker.getInstanceFailures(devin, Date.parse("2026-09-03T15:00:00.000Z"));
    expect(calls).toBe(3);
    unsubscribe();
    breaker.recordFailure({
      instanceId: devin,
      model: "swe-2-high",
      resetAt: "2026-09-03T16:00:00.000Z",
      nowMs: now,
    });
    expect(calls).toBe(3);
  });
});

describe("LimitAccount icon", () => {
  it("carries the provider icon through to pooled accounts", () => {
    const iconUrl = "https://cdn.agentclientprotocol.com/registry/v1/latest/devin.svg";
    const devinProvider = provider({
      instanceId: ProviderInstanceId.make("acpRegistry_devin"),
      driver: ProviderDriverKind.make("acpRegistry"),
      iconUrl,
      usageLimits: {
        checkedAt: "2026-09-03T11:00:00.000Z",
        windows: [{ ...window, usedPercent: 0 }],
      },
    });
    const presentations = new Map([
      [
        EnvironmentId.make("env-a"),
        {
          entry: { target: { label: "Laptop" } },
          serverConfig: { providers: [devinProvider] },
        },
      ],
    ]);
    expect(collectLimitAccounts(presentations)[0]?.iconUrl).toBe(iconUrl);
  });
});

describe("devinUsageWindowDetails", () => {
  it("distinguishes active and rate-limited copy for the Devin window only", () => {
    expect(devinUsageWindowDetails({ id: DEVIN_RATE_LIMIT_WINDOW_ID, usedPercent: 0 })).toEqual({
      label: "Rate limit",
      description: "Requests are not currently rate limited.",
    });
    expect(devinUsageWindowDetails({ id: DEVIN_RATE_LIMIT_WINDOW_ID, usedPercent: 100 })).toEqual({
      label: "Rate limit",
      description: "Requests are blocked until the limit resets.",
    });
    expect(devinUsageWindowDetails({ id: "five_hour", usedPercent: 100 })).toBeUndefined();
  });
});

describe("Devin advisory plan windows and usage provider kind", () => {
  const dailyReset = "2026-09-04T00:00:00.000Z";
  const weeklyReset = "2026-09-10T00:00:00.000Z";
  const rateReset = "2026-09-03T13:00:00.000Z";
  const dailyWindow = {
    id: "devin-daily",
    kind: "session" as const,
    label: "Daily",
    usedPercent: 25,
    resetsAt: dailyReset,
    windowDurationMins: 1440,
  };
  const weeklyExhausted = {
    id: "devin-weekly",
    kind: "weekly" as const,
    label: "Weekly",
    usedPercent: 100,
    resetsAt: weeklyReset,
    windowDurationMins: 10_080,
  };
  const rateLimitOpus = {
    id: DEVIN_RATE_LIMIT_WINDOW_ID,
    kind: "session" as const,
    label: "Rate limit",
    usedPercent: 100,
    resetsAt: rateReset,
    modelIds: ["claude-opus"],
  };

  it("exempts ACP Devin daily and weekly plan windows from exhaustion while preserving real rate limits", () => {
    const devinPlanOnly = provider({
      instanceId: ProviderInstanceId.make("acpRegistry_devin"),
      driver: ProviderDriverKind.make("acpRegistry"),
      usageLimits: {
        checkedAt: "2026-09-03T11:55:00.000Z",
        windows: [{ ...dailyWindow, usedPercent: 100 }, weeklyExhausted],
      },
    });
    expect(exhaustedUsageWindow(devinPlanOnly, now, "swe-2-high")).toBeUndefined();
    expect(exhaustedUsageWindow(devinPlanOnly, now, "claude-opus")).toBeUndefined();
    expect(exhaustedUsageWindow(devinPlanOnly, now)).toBeUndefined();

    const devinWithModelFailure = provider({
      ...devinPlanOnly,
      usageLimits: {
        checkedAt: "2026-09-03T11:55:00.000Z",
        windows: [dailyWindow, rateLimitOpus, weeklyExhausted],
      },
    });
    expect(exhaustedUsageWindow(devinWithModelFailure, now, "swe-2-high")).toBeUndefined();
    expect(exhaustedUsageWindow(devinWithModelFailure, now, "claude-opus")).toEqual(rateLimitOpus);
    expect(exhaustedUsageWindow(devinWithModelFailure, now)).toEqual(rateLimitOpus);
    // Once the operational rate limit expires, exhausted weekly quota still must not block.
    expect(
      exhaustedUsageWindow(devinWithModelFailure, Date.parse(rateReset), "claude-opus"),
    ).toBeUndefined();

    // Explicit generic ACP identity honors exhaustion even when window ids match Devin names.
    const explicitGenericAcp = provider({
      instanceId: ProviderInstanceId.make("acpRegistry_other"),
      driver: ProviderDriverKind.make("acpRegistry"),
      usageProviderKind: "acpRegistry",
      usageLimits: {
        checkedAt: "2026-09-03T11:55:00.000Z",
        windows: [{ ...dailyWindow, usedPercent: 100 }, weeklyExhausted],
      },
    });
    expect(exhaustedUsageWindow(explicitGenericAcp, now, "any-model")).toEqual({
      ...dailyWindow,
      usedPercent: 100,
    });
    expect(exhaustedUsageWindow(explicitGenericAcp, now)).toEqual({
      ...dailyWindow,
      usedPercent: 100,
    });

    // Other drivers remain unchanged even if a window shares a Devin id.
    const nonAcp = provider({
      driver: ProviderDriverKind.make("codex"),
      usageLimits: {
        checkedAt: "2026-09-03T11:55:00.000Z",
        windows: [weeklyExhausted],
      },
    });
    expect(exhaustedUsageWindow(nonAcp, now, "gpt-6.1-sol")).toEqual(weeklyExhausted);
  });

  it("excludes ACP Devin plan windows from implicit circuit-breaker bucket lookup while honoring explicit buckets", () => {
    const breaker = createUsageLimitCircuitBreaker();
    const devinId = ProviderInstanceId.make("acpRegistry_devin");
    const devinProvider = provider({
      instanceId: devinId,
      driver: ProviderDriverKind.make("acpRegistry"),
      usageLimits: {
        checkedAt: "2026-09-03T11:55:00.000Z",
        windows: [dailyWindow, weeklyExhausted],
      },
    });
    breaker.recordFailure({
      instanceId: devinId,
      quotaBucket: "devin-weekly",
      resetAt: weeklyReset,
      nowMs: now,
    });
    expect(
      breaker.getActiveFailure({
        instanceId: devinId,
        model: "swe-2-high",
        provider: devinProvider,
        nowMs: now,
      }),
    ).toBeUndefined();
    expect(
      breaker.getActiveFailure({
        instanceId: devinId,
        quotaBucket: "devin-weekly",
        provider: devinProvider,
        nowMs: now,
      }),
    ).toMatchObject({ scopeKey: "bucket:devin-weekly", resetAt: weeklyReset });

    // Explicit generic ACP identity keeps implicit bucket lookup even for Devin-named windows.
    const genericAcpId = ProviderInstanceId.make("acpRegistry_other");
    const genericAcpProvider = provider({
      instanceId: genericAcpId,
      driver: ProviderDriverKind.make("acpRegistry"),
      usageProviderKind: "acpRegistry",
      usageLimits: {
        checkedAt: "2026-09-03T11:55:00.000Z",
        windows: [weeklyExhausted],
      },
    });
    breaker.recordFailure({
      instanceId: genericAcpId,
      quotaBucket: "devin-weekly",
      resetAt: weeklyReset,
      nowMs: now,
    });
    expect(
      breaker.getActiveFailure({
        instanceId: genericAcpId,
        model: "any-model",
        provider: genericAcpProvider,
        nowMs: now,
      }),
    ).toMatchObject({ scopeKey: "bucket:devin-weekly", resetAt: weeklyReset });

    // Non-ACP drivers still perform implicit bucket selection as before.
    const codexId = ProviderInstanceId.make("codex");
    const codexProvider = provider({
      instanceId: codexId,
      driver: ProviderDriverKind.make("codex"),
      usageLimits: {
        checkedAt: "2026-09-03T11:55:00.000Z",
        windows: [weeklyExhausted],
      },
    });
    breaker.recordFailure({
      instanceId: codexId,
      quotaBucket: "devin-weekly",
      resetAt: weeklyReset,
      nowMs: now,
    });
    expect(
      breaker.getActiveFailure({
        instanceId: codexId,
        model: "gpt-6.1-sol",
        provider: codexProvider,
        nowMs: now,
      }),
    ).toMatchObject({ scopeKey: "bucket:devin-weekly" });
  });

  it("resolves shared usage provider kind by driver and exact Devin windows without rewriting drivers", () => {
    expect(usageLimitProviderKind("acpRegistry", [dailyWindow], "acpRegistry_local_1")).toBe(
      "devin",
    );
    expect(usageLimitProviderKind("acpRegistry", [weeklyExhausted])).toBe("devin");
    expect(usageLimitProviderKind("acpRegistry", [rateLimitOpus])).toBe("devin");
    expect(usageLimitProviderKind("acpRegistry", [], "acpRegistry_devin")).toBe("devin");
    expect(usageLimitProviderKind("acpRegistry", undefined, "acpRegistry_devin_work")).toBe(
      "devin",
    );
    expect(
      usageLimitProviderKind("acpRegistry", [{ id: "devin-daily-extra" }], "acpRegistry_devinish"),
    ).toBe("acpRegistry");
    expect(usageLimitProviderKind("acpRegistry", [window], "acpRegistry_other")).toBe(
      "acpRegistry",
    );
    expect(usageLimitProviderKind("claudeAgent", [dailyWindow])).toBe("claude");
    expect(usageLimitProviderKind("codex", [dailyWindow])).toBe("codex");
    expect(usageLimitProviderKind("devin")).toBe("devin");
    expect(usageLimitProviderKind("not-a-driver")).toBeNull();
  });

  it("keeps Devin and generic ACP accounts, pools, and commands separate while deduplicating same Devin account and preserving independent daily reading", () => {
    const devinRegistry = provider({
      instanceId: ProviderInstanceId.make("acpRegistry_devin"),
      driver: ProviderDriverKind.make("acpRegistry"),
      displayName: "Devin",
      auth: { status: "authenticated", email: "shared@example.com", label: "Core" },
      usageLimits: {
        checkedAt: "2026-09-03T11:50:00.000Z",
        credentialFingerprint: "fp-shared",
        windows: [dailyWindow, weeklyExhausted],
      },
    });
    const devinLocalDuplicate = provider({
      instanceId: ProviderInstanceId.make("acpRegistry_local_devin"),
      driver: ProviderDriverKind.make("acpRegistry"),
      displayName: "Devin Local",
      auth: { status: "unknown" },
      usageLimits: {
        checkedAt: "2026-09-03T11:58:00.000Z",
        credentialFingerprint: "fp-shared",
        windows: [dailyWindow, weeklyExhausted],
      },
    });
    const genericAcp = provider({
      instanceId: ProviderInstanceId.make("acpRegistry_other"),
      driver: ProviderDriverKind.make("acpRegistry"),
      displayName: "Other ACP",
      auth: { status: "authenticated", email: "shared@example.com" },
      usageLimits: {
        checkedAt: "2026-09-03T11:55:00.000Z",
        credentialFingerprint: "fp-shared",
        windows: [{ ...window, id: "acp-session", usedPercent: 10 }],
      },
    });
    const presentations = new Map([
      [
        EnvironmentId.make("env-a"),
        {
          entry: { target: { label: "Local" } },
          serverConfig: { providers: [devinRegistry, genericAcp] },
        },
      ],
    ]);
    const accounts = collectLimitAccounts(presentations);
    expect(accounts).toHaveLength(2);
    expect(accounts.every((account) => account.driver === "acpRegistry")).toBe(true);
    expect(
      accounts.map((account) => usageLimitProviderKind(account.driver, account.limits.windows)),
    ).toEqual(["devin", "acpRegistry"]);

    const pools = collectLimitPools(accounts, now);
    expect(pools).toHaveLength(2);
    expect(pools.every((pool) => pool.driver === "acpRegistry")).toBe(true);
    const devinPool = pools.find(
      (pool) => usageLimitProviderKind(pool.driver, pool.windows) === "devin",
    );
    const acpPool = pools.find(
      (pool) => usageLimitProviderKind(pool.driver, pool.windows) === "acpRegistry",
    );
    expect(devinPool?.accounts).toHaveLength(1);
    expect(acpPool?.accounts).toHaveLength(1);
    // Independent daily reading (25% used -> 75% remaining) is preserved even when weekly is 100%.
    expect(devinPool?.windows.find((w) => w.id === "devin-daily")?.remainingPercent).toBe(75);
    expect(devinPool?.windows.find((w) => w.id === "devin-weekly")?.remainingPercent).toBe(0);

    // Same Devin credential fingerprint deduplicates across registry (with email/plan) and local (without email/plan) in both orders.
    for (const pair of [
      [devinRegistry, devinLocalDuplicate],
      [devinLocalDuplicate, devinRegistry],
    ]) {
      const dedupPresentations = new Map([
        [
          EnvironmentId.make("env-a"),
          {
            entry: { target: { label: "Local" } },
            serverConfig: { providers: pair },
          },
        ],
      ]);
      const deduped = collectLimitAccounts(dedupPresentations, now);
      expect(deduped).toHaveLength(1);
      expect(deduped[0]).toMatchObject({
        key: "env-a:acpRegistry_local_devin",
        email: "shared@example.com",
        plan: "Core",
      });
      expect(deduped[0]?.limits.checkedAt).toBe("2026-09-03T11:58:00.000Z");

      const dedupReport = collectProviderUsageLimits(pair[0]!.instanceId, pair, [], now);
      expect(dedupReport?.accounts).toHaveLength(1);
      expect(dedupReport?.accounts[0]).toMatchObject({
        id: "acpRegistry_local_devin",
        email: "shared@example.com",
        plan: "Core",
      });
      expect(dedupReport?.accounts[0]?.limits.checkedAt).toBe("2026-09-03T11:58:00.000Z");
    }

    // Equal timestamps on native Devin duplicates pick a deterministic winner in both orders.
    const tiedRegistry = provider({
      ...devinRegistry,
      usageLimits: {
        ...devinRegistry.usageLimits!,
        checkedAt: "2026-09-03T11:58:00.000Z",
        windows: [{ ...dailyWindow, usedPercent: 15 }, weeklyExhausted],
      },
    });
    const tiedLocal = provider({
      ...devinLocalDuplicate,
      auth: { status: "authenticated", label: "Team" },
      usageLimits: {
        ...devinLocalDuplicate.usageLimits!,
        checkedAt: "2026-09-03T11:58:00.000Z",
        windows: [{ ...dailyWindow, usedPercent: 40 }, weeklyExhausted],
      },
    });
    for (const pair of [
      [tiedRegistry, tiedLocal],
      [tiedLocal, tiedRegistry],
    ]) {
      const tiedAccounts = collectLimitAccounts(
        new Map([
          [
            EnvironmentId.make("env-a"),
            { entry: { target: { label: "Local" } }, serverConfig: { providers: pair } },
          ],
        ]),
        now,
      );
      expect(tiedAccounts).toHaveLength(1);
      expect(tiedAccounts[0]).toMatchObject({
        key: "env-a:acpRegistry_devin",
        email: "shared@example.com",
        plan: "Core",
      });
      expect(tiedAccounts[0]?.limits.windows[0]?.usedPercent).toBe(15);

      const tiedReport = collectProviderUsageLimits(pair[0]!.instanceId, pair, [], now);
      expect(tiedReport?.accounts).toHaveLength(1);
      expect(tiedReport?.accounts[0]).toMatchObject({
        id: "acpRegistry_devin",
        email: "shared@example.com",
        plan: "Core",
      });
      expect(tiedReport?.accounts[0]?.limits.windows[0]?.usedPercent).toBe(15);
    }

    // Unnamed/blank winning native inherits freshest nonblank native presentation fields across all 6 permutations.
    const permute3 = <T>(items: readonly [T, T, T]): ReadonlyArray<readonly [T, T, T]> => [
      [items[0], items[1], items[2]],
      [items[0], items[2], items[1]],
      [items[1], items[0], items[2]],
      [items[1], items[2], items[0]],
      [items[2], items[0], items[1]],
      [items[2], items[1], items[0]],
    ];
    for (const blankName of [undefined, "", "   "] as const) {
      const unnamedWinner = provider({
        ...devinLocalDuplicate,
        instanceId: ProviderInstanceId.make("acpRegistry_devin_z"),
        displayName: blankName,
        accentColor: undefined,
        iconUrl: undefined,
        usageLimits: {
          ...devinLocalDuplicate.usageLimits!,
          checkedAt: "2026-09-03T11:59:00.000Z",
          windows: [{ ...dailyWindow, usedPercent: 10 }],
        },
      });
      const newerAlias = provider({
        ...devinRegistry,
        instanceId: ProviderInstanceId.make("acpRegistry_devin_b"),
        displayName: "Work",
        accentColor: "#111111",
        iconUrl: "https://work.example/icon.png",
        usageLimits: {
          ...devinRegistry.usageLimits!,
          checkedAt: "2026-09-03T11:55:00.000Z",
          windows: [{ ...dailyWindow, usedPercent: 25 }],
        },
      });
      const olderAlias = provider({
        ...devinRegistry,
        instanceId: ProviderInstanceId.make("acpRegistry_devin_a"),
        displayName: "Home",
        accentColor: "#222222",
        iconUrl: "https://home.example/icon.png",
        usageLimits: {
          ...devinRegistry.usageLimits!,
          checkedAt: "2026-09-03T11:50:00.000Z",
          windows: [{ ...dailyWindow, usedPercent: 30 }],
        },
      });
      for (const order of permute3([unnamedWinner, newerAlias, olderAlias])) {
        const pooled = collectLimitAccounts(
          new Map([
            [
              EnvironmentId.make("env-a"),
              { entry: { target: { label: "Local" } }, serverConfig: { providers: order } },
            ],
          ]),
          now,
        );
        expect(pooled).toHaveLength(1);
        expect(pooled[0]).toMatchObject({
          key: "env-a:acpRegistry_devin_z",
          displayName: "Work",
          accentColor: "#111111",
          iconUrl: "https://work.example/icon.png",
        });

        const chat = collectProviderUsageLimits(order[0]!.instanceId, order, [], now);
        expect(chat?.accounts).toHaveLength(1);
        expect(chat?.accounts[0]).toMatchObject({
          id: "acpRegistry_devin_z",
          instanceId: unnamedWinner.instanceId,
          displayName: "Work",
          label: "Work [acpRegistry_devin_z]",
          accentColor: "#111111",
        });
      }

      // Tied alias timestamps break deterministically by stable environment/instance ID across all 6 permutations.
      const tiedAliasA = provider({
        ...olderAlias,
        usageLimits: { ...olderAlias.usageLimits!, checkedAt: "2026-09-03T11:55:00.000Z" },
      });
      for (const order of permute3([unnamedWinner, newerAlias, tiedAliasA])) {
        const pooledTied = collectLimitAccounts(
          new Map([
            [
              EnvironmentId.make("env-a"),
              { entry: { target: { label: "Local" } }, serverConfig: { providers: order } },
            ],
          ]),
          now,
        );
        expect(pooledTied[0]).toMatchObject({
          key: "env-a:acpRegistry_devin_z",
          displayName: "Home",
          accentColor: "#222222",
          iconUrl: "https://home.example/icon.png",
        });

        const chatTied = collectProviderUsageLimits(order[0]!.instanceId, order, [], now);
        expect(chatTied?.accounts[0]).toMatchObject({
          id: "acpRegistry_devin_z",
          displayName: "Home",
          label: "Home [acpRegistry_devin_z]",
          accentColor: "#222222",
        });
      }
    }

    // Winning native with a nonblank displayName preserves its own name while independently inheriting missing accent/icon.
    const namedWinner = provider({
      ...devinLocalDuplicate,
      instanceId: ProviderInstanceId.make("acpRegistry_devin_named"),
      displayName: "Primary",
      accentColor: undefined,
      iconUrl: undefined,
      usageLimits: {
        ...devinLocalDuplicate.usageLimits!,
        checkedAt: "2026-09-03T11:59:00.000Z",
        windows: [{ ...dailyWindow, usedPercent: 10 }],
      },
    });
    const olderStyledAlias = provider({
      ...devinRegistry,
      instanceId: ProviderInstanceId.make("acpRegistry_devin_styled"),
      displayName: "Secondary",
      accentColor: "#333333",
      iconUrl: "https://styled.example/icon.png",
      usageLimits: {
        ...devinRegistry.usageLimits!,
        checkedAt: "2026-09-03T11:55:00.000Z",
        windows: [{ ...dailyWindow, usedPercent: 20 }],
      },
    });
    for (const pair of [
      [namedWinner, olderStyledAlias],
      [olderStyledAlias, namedWinner],
    ]) {
      const pooledNamed = collectLimitAccounts(
        new Map([
          [
            EnvironmentId.make("env-a"),
            { entry: { target: { label: "Local" } }, serverConfig: { providers: pair } },
          ],
        ]),
        now,
      );
      expect(pooledNamed[0]).toMatchObject({
        key: "env-a:acpRegistry_devin_named",
        displayName: "Primary",
        accentColor: "#333333",
        iconUrl: "https://styled.example/icon.png",
      });
      const chatNamed = collectProviderUsageLimits(pair[0]!.instanceId, pair, [], now);
      expect(chatNamed?.accounts[0]).toMatchObject({
        id: "acpRegistry_devin_named",
        displayName: "Primary",
        label: "Primary [acpRegistry_devin_named]",
        accentColor: "#333333",
      });
    }

    // /usage-limits report and command advertisement keep Devin and generic ACP separate.
    const devinReport = collectProviderUsageLimits(
      devinRegistry.instanceId,
      [devinRegistry, genericAcp],
      [],
      now,
    );
    expect(devinReport?.accounts.map((account) => account.id)).toEqual(["acpRegistry_devin"]);
    const acpReport = collectProviderUsageLimits(
      genericAcp.instanceId,
      [devinRegistry, genericAcp],
      [],
      now,
    );
    expect(acpReport?.accounts.map((account) => account.id)).toEqual(["acpRegistry_other"]);

    const genericWithoutLimits = provider({
      instanceId: ProviderInstanceId.make("acpRegistry_other"),
      driver: ProviderDriverKind.make("acpRegistry"),
    });
    const commanded = withUsageLimitsCommands([devinRegistry, genericWithoutLimits], []);
    expect(commanded[0]?.slashCommands.map((c) => c.name)).toEqual(["usage-limits"]);
    expect(commanded[1]?.slashCommands).toEqual([]);
  });

  it("prefers explicit usageProviderKind for unavailable windowless local Devin and gates commands and reports per instance", () => {
    expect(usageLimitProviderKind("acpRegistry", [], "acpRegistry_custom_box", "devin")).toBe(
      "devin",
    );
    expect(
      usageLimitProviderKind("acpRegistry", undefined, "acpRegistry_custom_box", "acpRegistry"),
    ).toBe("acpRegistry");
    // Legacy snapshots without usageProviderKind still fall back to exact windows and canonical IDs.
    expect(usageLimitProviderKind("acpRegistry", [dailyWindow], "acpRegistry_custom_box")).toBe(
      "devin",
    );
    expect(usageLimitProviderKind("acpRegistry", [], "acpRegistry_devin")).toBe("devin");

    const localDevinUnavailable = provider({
      instanceId: ProviderInstanceId.make("acpRegistry_local_box"),
      driver: ProviderDriverKind.make("acpRegistry"),
      usageProviderKind: "devin",
      displayName: "My Local Agent",
      auth: { status: "unknown" },
      usageLimits: {
        checkedAt: "2026-09-03T11:55:00.000Z",
        windows: [],
        unavailable: { reason: "unsupported" },
      },
    });
    const genericAcpWithOwnCommand = provider({
      instanceId: ProviderInstanceId.make("acpRegistry_other"),
      driver: ProviderDriverKind.make("acpRegistry"),
      usageProviderKind: "acpRegistry",
      displayName: "Other ACP",
      slashCommands: [{ name: "usage-limits", description: "Provider's own" }],
      workspaceSnapshots: [
        {
          cwd: "/tmp/project",
          checkedAt: "2026-09-03T11:55:00.000Z",
          slashCommands: [{ name: "usage-limits", description: "Provider's own" }],
          skills: [],
        },
      ],
    });
    const providers = [localDevinUnavailable, genericAcpWithOwnCommand];

    expect(hasProviderUsageLimits(localDevinUnavailable.instanceId, providers, [])).toBe(true);
    expect(hasProviderUsageLimits(genericAcpWithOwnCommand.instanceId, providers, [])).toBe(false);
    expect(
      hasProviderUsageLimits(ProviderInstanceId.make("acpRegistry_missing"), providers, []),
    ).toBe(false);

    const commanded = withUsageLimitsCommands(providers, []);
    expect(commanded[0]?.slashCommands.map((c) => c.name)).toEqual(["usage-limits"]);
    expect(commanded[1]).toBe(genericAcpWithOwnCommand);
    expect(commanded[1]?.slashCommands).toEqual([
      { name: "usage-limits", description: "Provider's own" },
    ]);
    expect(commanded[1]?.workspaceSnapshots?.[0]?.slashCommands).toEqual([
      { name: "usage-limits", description: "Provider's own" },
    ]);

    const devinReport = collectProviderUsageLimits(
      localDevinUnavailable.instanceId,
      providers,
      [],
      now,
    );
    expect(devinReport?.accounts).toHaveLength(1);
    expect(devinReport?.accounts[0]?.id).toBe("acpRegistry_local_box");
    expect(devinReport?.accounts[0]?.driver).toBe("acpRegistry");
    expect(devinReport?.accounts[0]?.usageProviderKind).toBe("devin");
    expect(
      collectProviderUsageLimits(genericAcpWithOwnCommand.instanceId, providers, [], now),
    ).toBeNull();

    // Unreadable source still surfaces notice and offers the command to generic ACP.
    const unreadableSource = [
      {
        id: UsageLimitSourceId.make("hub"),
        kind: "cliproxy" as const,
        label: "Accounts",
        checkedAt: "2026-09-03T11:55:00.000Z",
        accounts: [],
        error: "token expired",
      },
    ];
    expect(
      hasProviderUsageLimits(genericAcpWithOwnCommand.instanceId, providers, unreadableSource),
    ).toBe(true);
    expect(
      collectProviderUsageLimits(
        genericAcpWithOwnCommand.instanceId,
        providers,
        unreadableSource,
        now,
      )?.notices,
    ).toEqual(["Accounts: token expired"]);

    // Mixed ACP source transitions change coverage so command catalogs refresh.
    const acpGenericSource = [
      {
        id: UsageLimitSourceId.make("hub"),
        kind: "cliproxy" as const,
        label: "Accounts",
        checkedAt: "2026-09-03T11:55:00.000Z",
        accounts: [
          {
            id: "generic-1",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "acpRegistry" as const,
            usageLimits: { checkedAt: "2026-09-03T11:55:00.000Z", windows: [] },
          },
        ],
      },
    ];
    const acpDevinSource = [
      {
        ...acpGenericSource[0]!,
        accounts: [
          {
            id: "devin-1",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin" as const,
            usageLimits: { checkedAt: "2026-09-03T11:55:00.000Z", windows: [] },
          },
        ],
      },
    ];
    expect(sameUsageLimitCommandCoverage(acpGenericSource, acpDevinSource)).toBe(false);
    expect(sameUsageLimitCommandCoverage(acpDevinSource, acpDevinSource)).toBe(true);
  });

  it("merges duplicate Devin accounts keeping freshest usable plan and combining active operational failures independently in both orders", () => {
    const olderWithOpusFailure = provider({
      instanceId: ProviderInstanceId.make("acpRegistry_devin"),
      driver: ProviderDriverKind.make("acpRegistry"),
      usageProviderKind: "devin",
      displayName: "Devin",
      auth: { status: "unknown" },
      usageLimits: {
        checkedAt: "2026-09-03T11:50:00.000Z",
        credentialFingerprint: "fp-shared",
        windows: [
          { ...dailyWindow, usedPercent: 10 },
          { ...weeklyExhausted, usedPercent: 20 },
          {
            ...rateLimitOpus,
            resetsAt: "2026-09-03T12:30:00.000Z",
            modelIds: ["claude-opus"],
          },
        ],
      },
    });
    const newerCleanPlan = provider({
      instanceId: ProviderInstanceId.make("acpRegistry_local_box"),
      driver: ProviderDriverKind.make("acpRegistry"),
      usageProviderKind: "devin",
      displayName: "My Local Agent",
      auth: { status: "unknown" },
      usageLimits: {
        checkedAt: "2026-09-03T11:58:00.000Z",
        credentialFingerprint: "fp-shared",
        windows: [
          { ...dailyWindow, usedPercent: 79 },
          { ...weeklyExhausted, usedPercent: 78 },
        ],
      },
    });

    for (const pair of [
      [olderWithOpusFailure, newerCleanPlan],
      [newerCleanPlan, olderWithOpusFailure],
    ]) {
      const presentations = new Map([
        [
          EnvironmentId.make("env-a"),
          { entry: { target: { label: "Local" } }, serverConfig: { providers: pair } },
        ],
      ]);
      const accounts = collectLimitAccounts(presentations, now);
      expect(accounts).toHaveLength(1);
      expect(accounts[0]?.usageProviderKind).toBe("devin");
      expect(accounts[0]?.limits.checkedAt).toBe("2026-09-03T11:58:00.000Z");
      expect(
        accounts[0]?.limits.windows.map((w) => [w.id, w.usedPercent, w.resetsAt, w.modelIds]),
      ).toEqual([
        ["devin-daily", 79, dailyReset, undefined],
        ["devin-rate-limit", 100, "2026-09-03T12:30:00.000Z", ["claude-opus"]],
        ["devin-weekly", 78, weeklyReset, undefined],
      ]);

      const pools = collectLimitPools(accounts, now);
      expect(pools).toHaveLength(1);
      expect(pools[0]?.usageProviderKind).toBe("devin");
      expect(pools[0]?.windows.map((w) => w.id)).toContain("devin-rate-limit");

      // After operational failure expiry, pooled view drops only devin-rate-limit.
      const expiredPools = collectLimitPools(accounts, Date.parse("2026-09-03T12:31:00.000Z"));
      expect(expiredPools[0]?.windows.map((w) => w.id)).toEqual(["devin-daily", "devin-weekly"]);

      const report = collectProviderUsageLimits(pair[0]!.instanceId, pair, [], now);
      expect(report?.accounts).toHaveLength(1);
      expect(report?.accounts[0]?.usageProviderKind).toBe("devin");
      expect(report?.accounts[0]?.limits.checkedAt).toBe("2026-09-03T11:58:00.000Z");
      expect(
        report?.accounts[0]?.limits.windows.map((w) => [
          w.id,
          w.usedPercent,
          w.resetsAt,
          w.modelIds,
        ]),
      ).toEqual([
        ["devin-daily", 79, dailyReset, undefined],
        ["devin-rate-limit", 100, "2026-09-03T12:30:00.000Z", ["claude-opus"]],
        ["devin-weekly", 78, weeklyReset, undefined],
      ]);

      // Report at expired time drops the expired operational failure.
      const expiredReport = collectProviderUsageLimits(
        pair[0]!.instanceId,
        pair,
        [],
        Date.parse("2026-09-03T12:31:00.000Z"),
      );
      expect(expiredReport?.accounts[0]?.limits.windows.map((w) => w.id)).toEqual([
        "devin-daily",
        "devin-weekly",
      ]);
    }

    // Multiple active model-scoped failures produce sorted model union and latest reset.
    const withSweFailure = provider({
      ...newerCleanPlan,
      usageLimits: {
        ...newerCleanPlan.usageLimits!,
        windows: [
          ...newerCleanPlan.usageLimits!.windows,
          {
            ...rateLimitOpus,
            resetsAt: "2026-09-03T12:45:00.000Z",
            modelIds: ["swe-2"],
          },
        ],
      },
    });
    for (const pair of [
      [olderWithOpusFailure, withSweFailure],
      [withSweFailure, olderWithOpusFailure],
    ]) {
      const report = collectProviderUsageLimits(pair[0]!.instanceId, pair, [], now);
      const failure = report?.accounts[0]?.limits.windows.find(
        (w) => w.id === DEVIN_RATE_LIMIT_WINDOW_ID,
      );
      expect(failure?.resetsAt).toBe("2026-09-03T12:45:00.000Z");
      expect(failure?.modelIds).toEqual(["claude-opus", "swe-2"]);
    }

    // Whole-instance failure takes precedence over model-scoped failure while keeping latest reset.
    const withWholeInstanceFailure = provider({
      ...olderWithOpusFailure,
      usageLimits: {
        ...olderWithOpusFailure.usageLimits!,
        windows: [
          { ...dailyWindow, usedPercent: 10 },
          {
            id: DEVIN_RATE_LIMIT_WINDOW_ID,
            kind: "session",
            label: "Rate limit",
            usedPercent: 100,
            resetsAt: "2026-09-03T12:20:00.000Z",
          },
        ],
      },
    });
    for (const pair of [
      [withWholeInstanceFailure, withSweFailure],
      [withSweFailure, withWholeInstanceFailure],
    ]) {
      const report = collectProviderUsageLimits(pair[0]!.instanceId, pair, [], now);
      const failure = report?.accounts[0]?.limits.windows.find(
        (w) => w.id === DEVIN_RATE_LIMIT_WINDOW_ID,
      );
      expect(failure?.resetsAt).toBe("2026-09-03T12:45:00.000Z");
      expect(failure?.modelIds).toBeUndefined();
    }

    // Expired failure attached to an older report is NOT resurrected onto a newer clean plan.
    const olderWithExpiredFailure = provider({
      ...olderWithOpusFailure,
      usageLimits: {
        ...olderWithOpusFailure.usageLimits!,
        windows: [
          { ...dailyWindow, usedPercent: 10 },
          { ...rateLimitOpus, resetsAt: "2026-09-03T11:55:00.000Z" },
        ],
      },
    });
    for (const pair of [
      [olderWithExpiredFailure, newerCleanPlan],
      [newerCleanPlan, olderWithExpiredFailure],
    ]) {
      const presentations = new Map([
        [
          EnvironmentId.make("env-a"),
          { entry: { target: { label: "Local" } }, serverConfig: { providers: pair } },
        ],
      ]);
      const accounts = collectLimitAccounts(presentations, now);
      expect(accounts[0]?.limits.windows.map((w) => w.id)).toEqual(["devin-daily", "devin-weekly"]);
    }
  });

  it("resolves mixed Devin email, fingerprint, and workspace identities without collapsing conflicts", () => {
    const devinWithEmail = provider({
      instanceId: ProviderInstanceId.make("acpRegistry_devin_corp"),
      driver: ProviderDriverKind.make("acpRegistry"),
      usageProviderKind: "devin",
      displayName: "Devin Corp",
      auth: { status: "authenticated", email: "Shared@Example.com", label: "Core" },
      usageLimits: {
        checkedAt: "2026-09-03T11:50:00.000Z",
        credentialFingerprint: "fp-same",
        windows: [{ ...dailyWindow, usedPercent: 30 }],
      },
    });
    const devinWithoutEmail = provider({
      instanceId: ProviderInstanceId.make("acpRegistry_devin_home"),
      driver: ProviderDriverKind.make("acpRegistry"),
      usageProviderKind: "devin",
      displayName: "Devin Home",
      auth: { status: "unknown" },
      usageLimits: {
        checkedAt: "2026-09-03T11:58:00.000Z",
        credentialFingerprint: "fp-same",
        windows: [{ ...dailyWindow, usedPercent: 45 }],
      },
    });
    const devinSourceWithEmail = [
      {
        id: UsageLimitSourceId.make("hub"),
        kind: "cliproxy" as const,
        label: "Accounts",
        checkedAt: "2026-09-03T11:59:00.000Z",
        accounts: [
          {
            id: "devin-hub",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin" as const,
            email: "shared@example.com",
            plan: "Team",
            usageLimits: {
              checkedAt: "2026-09-03T11:59:00.000Z",
              credentialFingerprint: "fp-same",
              windows: [{ ...dailyWindow, usedPercent: 52 }],
            },
          },
        ],
      },
    ];
    const devinSourceWithoutEmail = [
      {
        ...devinSourceWithEmail[0]!,
        accounts: [
          {
            id: "devin-hub-no-email",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin" as const,
            plan: "Team",
            usageLimits: {
              checkedAt: "2026-09-03T11:59:00.000Z",
              credentialFingerprint: "fp-same",
              windows: [{ ...dailyWindow, usedPercent: 52 }],
            },
          },
        ],
      },
    ];

    // Native + source with email/plan on only one side deduplicates and preserves metadata in either direction.
    for (const [nativeList, sourceList, expectedEmail] of [
      [[devinWithoutEmail], devinSourceWithEmail, "shared@example.com"],
      [[devinWithEmail], devinSourceWithoutEmail, "Shared@Example.com"],
    ] as const) {
      const presentations = new Map([
        [
          EnvironmentId.make("env-a"),
          {
            entry: { target: { label: "Local" } },
            serverConfig: { providers: nativeList, usageLimitSources: sourceList },
          },
        ],
      ]);
      const accounts = collectLimitAccounts(presentations, now);
      expect(accounts).toHaveLength(1);
      expect(accounts[0]).toMatchObject({ email: expectedEmail, plan: "Team" });
      expect(accounts[0]?.limits.checkedAt).toBe("2026-09-03T11:59:00.000Z");
      const pools = collectLimitPools(accounts, now);
      expect(pools).toHaveLength(1);
      expect(pools[0]?.accounts).toHaveLength(1);

      const report = collectProviderUsageLimits(
        nativeList[0]!.instanceId,
        nativeList,
        sourceList,
        now,
      );
      expect(report?.accounts).toHaveLength(1);
      expect(report?.accounts[0]).toMatchObject({
        id: nativeList[0]!.instanceId,
        instanceId: nativeList[0]!.instanceId,
        email: expectedEmail,
        plan: "Team",
      });
      expect(report?.accounts[0]?.limits.checkedAt).toBe("2026-09-03T11:59:00.000Z");
    }

    // Fresher native without email/plan retains older linked email and plan while keeping native windows and routing.
    const fresherNativeWithoutMetadata = provider({
      ...devinWithoutEmail,
      usageLimits: {
        checkedAt: "2026-09-03T12:00:00.000Z",
        credentialFingerprint: "fp-same",
        windows: [{ ...dailyWindow, usedPercent: 61 }],
      },
    });
    const olderSourceWithMetadata = decodeUsageLimitSources([
      {
        ...devinSourceWithEmail[0]!,
        checkedAt: "2026-09-03T11:50:00.000Z",
        accounts: [
          {
            ...devinSourceWithEmail[0]!.accounts[0]!,
            usageLimits: {
              ...devinSourceWithEmail[0]!.accounts[0]!.usageLimits,
              checkedAt: "2026-09-03T11:50:00.000Z",
            },
          },
        ],
      },
    ]);
    const fresherNativeAccounts = collectLimitAccounts(
      new Map([
        [
          EnvironmentId.make("env-a"),
          {
            entry: { target: { label: "Local" } },
            serverConfig: {
              providers: [fresherNativeWithoutMetadata],
              usageLimitSources: olderSourceWithMetadata,
            },
          },
        ],
      ]),
      now,
    );
    expect(fresherNativeAccounts).toHaveLength(1);
    expect(fresherNativeAccounts[0]).toMatchObject({
      email: "shared@example.com",
      plan: "Team",
    });
    expect(fresherNativeAccounts[0]?.limits.windows[0]?.usedPercent).toBe(61);
    const fresherNativeReport = collectProviderUsageLimits(
      fresherNativeWithoutMetadata.instanceId,
      [fresherNativeWithoutMetadata],
      olderSourceWithMetadata,
      now,
    );
    expect(fresherNativeReport?.accounts).toHaveLength(1);
    expect(fresherNativeReport?.accounts[0]).toMatchObject({
      id: fresherNativeWithoutMetadata.instanceId,
      instanceId: fresherNativeWithoutMetadata.instanceId,
      email: "shared@example.com",
      plan: "Team",
    });
    expect(fresherNativeReport?.accounts[0]?.limits.windows[0]?.usedPercent).toBe(61);

    // Same email with conflicting fingerprints must remain separate accounts, and an email-only report stays separate.
    const sameEmailOtherFp = provider({
      ...devinWithEmail,
      instanceId: ProviderInstanceId.make("acpRegistry_devin_other_fp"),
      usageLimits: {
        checkedAt: "2026-09-03T11:55:00.000Z",
        credentialFingerprint: "fp-different",
        windows: [{ ...dailyWindow, usedPercent: 60 }],
      },
    });
    const emailOnlyAmbiguous = provider({
      ...devinWithEmail,
      instanceId: ProviderInstanceId.make("acpRegistry_devin_email_only"),
      usageLimits: {
        checkedAt: "2026-09-03T11:56:00.000Z",
        windows: [{ ...dailyWindow, usedPercent: 65 }],
      },
    });
    const fpConflictProviders = [devinWithEmail, sameEmailOtherFp, emailOnlyAmbiguous];
    const fpConflictAccounts = collectLimitAccounts(
      new Map([
        [
          EnvironmentId.make("env-a"),
          {
            entry: { target: { label: "Local" } },
            serverConfig: { providers: fpConflictProviders },
          },
        ],
      ]),
      now,
    );
    expect(fpConflictAccounts).toHaveLength(3);
    expect(collectLimitPools(fpConflictAccounts, now)[0]?.accounts).toHaveLength(3);
    expect(
      collectProviderUsageLimits(devinWithEmail.instanceId, fpConflictProviders, [], now)?.accounts,
    ).toHaveLength(3);

    // Same fingerprint with conflicting emails stays separate, and a fingerprint-only report stays separate.
    const sameFpOtherEmail = provider({
      ...devinWithEmail,
      instanceId: ProviderInstanceId.make("acpRegistry_devin_other_email"),
      auth: { status: "authenticated", email: "other@example.com" },
    });
    const emailConflictProviders = [devinWithEmail, sameFpOtherEmail, devinWithoutEmail];
    expect(
      collectLimitAccounts(
        new Map([
          [
            EnvironmentId.make("env-a"),
            {
              entry: { target: { label: "Local" } },
              serverConfig: { providers: emailConflictProviders },
            },
          ],
        ]),
        now,
      ),
    ).toHaveLength(3);
    expect(
      collectProviderUsageLimits(devinWithEmail.instanceId, emailConflictProviders, [], now)
        ?.accounts,
    ).toHaveLength(3);

    // Unambiguous single workspace merges with workspace-less mixed-email duplicate, while an unreadable second workspace blocks collapsing.
    const wsA = provider({
      ...devinWithEmail,
      instanceId: ProviderInstanceId.make("acpRegistry_devin_ws_a"),
      auth: { status: "authenticated", email: "shared@example.com", workspaceId: "ws-a" },
    });
    const singleWsProviders = [wsA, devinWithoutEmail];
    expect(
      collectLimitAccounts(
        new Map([
          [
            EnvironmentId.make("env-a"),
            {
              entry: { target: { label: "Local" } },
              serverConfig: { providers: singleWsProviders },
            },
          ],
        ]),
        now,
      ),
    ).toHaveLength(1);
    expect(
      collectProviderUsageLimits(wsA.instanceId, singleWsProviders, [], now)?.accounts,
    ).toHaveLength(1);

    const unreadableWsB = provider({
      instanceId: ProviderInstanceId.make("acpRegistry_devin_ws_b_unreadable"),
      driver: ProviderDriverKind.make("acpRegistry"),
      usageProviderKind: "devin",
      auth: { status: "authenticated", email: "shared@example.com", workspaceId: "ws-b" },
    });
    const ambiguousWsProviders = [wsA, devinWithoutEmail, unreadableWsB];
    expect(
      collectLimitAccounts(
        new Map([
          [
            EnvironmentId.make("env-a"),
            {
              entry: { target: { label: "Local" } },
              serverConfig: { providers: ambiguousWsProviders },
            },
          ],
        ]),
        now,
      ),
    ).toHaveLength(2);
    expect(
      collectProviderUsageLimits(wsA.instanceId, ambiguousWsProviders, [], now)?.accounts,
    ).toHaveLength(2);

    // Distinct workspaces with same email and fingerprint stay separate even when readable.
    const readableWsB = provider({
      ...wsA,
      instanceId: ProviderInstanceId.make("acpRegistry_devin_ws_b"),
      auth: { status: "authenticated", email: "shared@example.com", workspaceId: "ws-b" },
    });
    expect(
      collectProviderUsageLimits(wsA.instanceId, [wsA, readableWsB, devinWithoutEmail], [], now)
        ?.accounts,
    ).toHaveLength(3);
  });

  it("evaluates overlapping expired failures against the default clock and excludes idle 0% rate-limit windows", () => {
    const withWholeInstanceFailure = provider({
      instanceId: ProviderInstanceId.make("acpRegistry_devin"),
      driver: ProviderDriverKind.make("acpRegistry"),
      usageProviderKind: "devin",
      auth: { status: "authenticated", email: "shared@example.com" },
      usageLimits: {
        checkedAt: "2026-09-03T11:50:00.000Z",
        credentialFingerprint: "fp-shared",
        windows: [
          { ...dailyWindow, usedPercent: 10 },
          {
            id: DEVIN_RATE_LIMIT_WINDOW_ID,
            kind: "session",
            label: "Rate limit",
            usedPercent: 100,
            resetsAt: "2026-09-03T12:20:00.000Z",
          },
        ],
      },
    });
    const withSweFailure = provider({
      instanceId: ProviderInstanceId.make("acpRegistry_local_box"),
      driver: ProviderDriverKind.make("acpRegistry"),
      usageProviderKind: "devin",
      auth: { status: "unknown" },
      usageLimits: {
        checkedAt: "2026-09-03T11:58:00.000Z",
        credentialFingerprint: "fp-shared",
        windows: [
          { ...dailyWindow, usedPercent: 79 },
          { ...weeklyExhausted, usedPercent: 78 },
          {
            ...rateLimitOpus,
            resetsAt: "2026-09-03T12:45:00.000Z",
            modelIds: ["swe-2"],
          },
        ],
      },
    });

    vi.useFakeTimers();
    try {
      for (const timestamp of ["2026-09-03T12:20:00.000Z", "2026-09-03T12:31:00.000Z"]) {
        const evalMs = Date.parse(timestamp);
        vi.setSystemTime(evalMs);
        for (const pair of [
          [withWholeInstanceFailure, withSweFailure],
          [withSweFailure, withWholeInstanceFailure],
        ]) {
          const presentations = new Map([
            [
              EnvironmentId.make("env-a"),
              { entry: { target: { label: "Local" } }, serverConfig: { providers: pair } },
            ],
          ]);
          // Omitting `now` must evaluate failure expiry against current time, not probe checkedAt.
          const accounts = collectLimitAccounts(presentations);
          expect(accounts).toHaveLength(1);
          const accountFailure = accounts[0]?.limits.windows.find(
            (w) => w.id === DEVIN_RATE_LIMIT_WINDOW_ID,
          );
          expect(accountFailure?.resetsAt).toBe("2026-09-03T12:45:00.000Z");
          expect(accountFailure?.modelIds).toEqual(["swe-2"]);

          const report = collectProviderUsageLimits(pair[0]!.instanceId, pair, [], evalMs);
          const reportFailure = report?.accounts[0]?.limits.windows.find(
            (w) => w.id === DEVIN_RATE_LIMIT_WINDOW_ID,
          );
          expect(reportFailure?.resetsAt).toBe("2026-09-03T12:45:00.000Z");
          expect(reportFailure?.modelIds).toEqual(["swe-2"]);
        }
      }

      vi.setSystemTime(Date.parse("2026-09-03T12:45:00.000Z"));
      const afterAllExpired = collectLimitAccounts(
        new Map([
          [
            EnvironmentId.make("env-a"),
            {
              entry: { target: { label: "Local" } },
              serverConfig: { providers: [withWholeInstanceFailure, withSweFailure] },
            },
          ],
        ]),
      );
      expect(afterAllExpired[0]?.limits.windows.map((w) => w.id)).toEqual([
        "devin-daily",
        "devin-weekly",
      ]);
    } finally {
      vi.useRealTimers();
    }

    // Legacy idle 0% devin-rate-limit window is excluded alone and never widens an active model-scoped failure.
    const withIdleZero = provider({
      ...withWholeInstanceFailure,
      usageLimits: {
        checkedAt: "2026-09-03T11:55:00.000Z",
        credentialFingerprint: "fp-shared",
        windows: [
          { ...dailyWindow, usedPercent: 10 },
          {
            id: DEVIN_RATE_LIMIT_WINDOW_ID,
            kind: "session",
            label: "Rate limit",
            usedPercent: 0,
            resetsAt: "2026-09-03T12:45:00.000Z",
          },
        ],
      },
    });
    const idleAlone = collectProviderUsageLimits(withIdleZero.instanceId, [withIdleZero], [], now);
    expect(idleAlone?.accounts[0]?.limits.windows.map((w) => w.id)).toEqual(["devin-daily"]);

    for (const pair of [
      [withIdleZero, withSweFailure],
      [withSweFailure, withIdleZero],
    ]) {
      const accounts = collectLimitAccounts(
        new Map([
          [
            EnvironmentId.make("env-a"),
            { entry: { target: { label: "Local" } }, serverConfig: { providers: pair } },
          ],
        ]),
        now,
      );
      const failure = accounts[0]?.limits.windows.find((w) => w.id === DEVIN_RATE_LIMIT_WINDOW_ID);
      expect(failure?.modelIds).toEqual(["swe-2"]);
      expect(failure?.usedPercent).toBe(100);

      const report = collectProviderUsageLimits(pair[0]!.instanceId, pair, [], now);
      const reportFailure = report?.accounts[0]?.limits.windows.find(
        (w) => w.id === DEVIN_RATE_LIMIT_WINDOW_ID,
      );
      expect(reportFailure?.modelIds).toEqual(["swe-2"]);
      expect(reportFailure?.usedPercent).toBe(100);
    }
  });

  it("preserves legacy Devin identity through pruning for expired-only native and source reports", () => {
    const expiredAt = Date.parse("2026-09-03T12:31:00.000Z");
    const legacyLocalDevin = provider({
      instanceId: ProviderInstanceId.make("acpRegistry_custom_local"),
      driver: ProviderDriverKind.make("acpRegistry"),
      displayName: "Local Box",
      auth: { status: "unknown" },
      usageLimits: {
        checkedAt: "2026-09-03T11:50:00.000Z",
        windows: [
          {
            id: DEVIN_RATE_LIMIT_WINDOW_ID,
            kind: "session",
            label: "Rate limit",
            usedPercent: 100,
            resetsAt: "2026-09-03T12:20:00.000Z",
          },
        ],
      },
    });
    const legacySourceDevin = [
      {
        id: UsageLimitSourceId.make("hub"),
        kind: "cliproxy" as const,
        label: "Accounts",
        checkedAt: "2026-09-03T11:50:00.000Z",
        accounts: [
          {
            id: "legacy-devin",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageLimits: {
              checkedAt: "2026-09-03T11:50:00.000Z",
              windows: [
                {
                  id: DEVIN_RATE_LIMIT_WINDOW_ID,
                  kind: "session" as const,
                  label: "Rate limit",
                  usedPercent: 100,
                  resetsAt: "2026-09-03T12:20:00.000Z",
                },
              ],
            },
          },
        ],
      },
    ];

    const report = collectProviderUsageLimits(
      legacyLocalDevin.instanceId,
      [legacyLocalDevin],
      legacySourceDevin,
      expiredAt,
    );
    expect(report?.accounts).toHaveLength(2);
    expect(report?.accounts[0]).toMatchObject({
      id: "acpRegistry_custom_local",
      driver: "acpRegistry",
      usageProviderKind: "devin",
    });
    expect(report?.accounts[0]?.limits.windows).toEqual([]);
    expect(report?.accounts[1]).toMatchObject({
      id: "hub:legacy-devin",
      driver: "acpRegistry",
      usageProviderKind: "devin",
    });
    expect(report?.accounts[1]?.limits.windows).toEqual([]);

    // Pair a readable Devin sibling with active, exact-expiry, expired and idle-only readings across source and native orders.
    const exactExpiryAt = Date.parse("2026-09-03T12:20:00.000Z");
    const readableSourceAccount = {
      id: "devin-live.json",
      driver: ProviderDriverKind.make("acpRegistry"),
      usageProviderKind: "devin" as const,
      email: "shared@example.com",
      plan: "Team",
      usageLimits: {
        checkedAt: "2026-09-03T11:58:00.000Z",
        credentialFingerprint: "fp-legacy",
        windows: [dailyWindow, weeklyExhausted],
      },
    };
    const rateLimitOnlySource = {
      id: "devin-rl.json",
      driver: ProviderDriverKind.make("acpRegistry"),
      usageLimits: {
        checkedAt: "2026-09-03T11:55:00.000Z",
        credentialFingerprint: "fp-legacy",
        windows: [
          {
            ...rateLimitOpus,
            resetsAt: "2026-09-03T12:20:00.000Z",
            modelIds: ["claude-opus"],
          },
        ],
      },
    };
    const idleOnlySource = {
      id: "devin-idle.json",
      driver: ProviderDriverKind.make("acpRegistry"),
      usageLimits: {
        checkedAt: "2026-09-03T11:59:00.000Z",
        credentialFingerprint: "fp-legacy",
        windows: [
          {
            id: DEVIN_RATE_LIMIT_WINDOW_ID,
            kind: "session" as const,
            label: "Rate limit",
            usedPercent: 0,
            resetsAt: "2026-09-03T12:45:00.000Z",
          },
        ],
      },
    };
    const sourceOnlyDevin = provider({
      instanceId: ProviderInstanceId.make("acpRegistry_devin"),
      driver: ProviderDriverKind.make("acpRegistry"),
      usageProviderKind: "devin",
      displayName: "Devin",
    });

    for (const pair of [
      [readableSourceAccount, rateLimitOnlySource],
      [rateLimitOnlySource, readableSourceAccount],
    ]) {
      const decoded = decodeUsageLimitSources([
        {
          id: UsageLimitSourceId.make("hub"),
          kind: "cliproxy" as const,
          label: "Accounts",
          checkedAt: "2026-09-03T11:58:00.000Z",
          accounts: pair,
        },
      ]);
      const activeReport = collectProviderUsageLimits(
        sourceOnlyDevin.instanceId,
        [sourceOnlyDevin],
        decoded,
        now,
      );
      expect(activeReport?.accounts).toHaveLength(1);
      expect(activeReport?.accounts[0]?.limits.windows.map((w) => [w.id, w.modelIds])).toEqual([
        ["devin-daily", undefined],
        ["devin-rate-limit", ["claude-opus"]],
        ["devin-weekly", undefined],
      ]);

      for (const evalAt of [exactExpiryAt, expiredAt]) {
        const prunedReport = collectProviderUsageLimits(
          sourceOnlyDevin.instanceId,
          [sourceOnlyDevin],
          decoded,
          evalAt,
        );
        expect(prunedReport?.accounts).toHaveLength(1);
        expect(prunedReport?.accounts[0]?.limits.windows.map((w) => w.id)).toEqual([
          "devin-daily",
          "devin-weekly",
        ]);
      }
    }

    for (const pair of [
      [readableSourceAccount, idleOnlySource],
      [idleOnlySource, readableSourceAccount],
    ]) {
      const decoded = decodeUsageLimitSources([
        {
          id: UsageLimitSourceId.make("hub"),
          kind: "cliproxy" as const,
          label: "Accounts",
          checkedAt: "2026-09-03T11:59:00.000Z",
          accounts: pair,
        },
      ]);
      const reportWithIdle = collectProviderUsageLimits(
        sourceOnlyDevin.instanceId,
        [sourceOnlyDevin],
        decoded,
        now,
      );
      expect(reportWithIdle?.accounts).toHaveLength(1);
      expect(reportWithIdle?.accounts[0]?.limits.windows.map((w) => w.id)).toEqual([
        "devin-daily",
        "devin-weekly",
      ]);
    }

    // Two pruned-only siblings with no readable sibling collapse into one empty fallback regardless of order.
    for (const pair of [
      [rateLimitOnlySource, idleOnlySource],
      [idleOnlySource, rateLimitOnlySource],
    ]) {
      const decoded = decodeUsageLimitSources([
        {
          id: UsageLimitSourceId.make("hub"),
          kind: "cliproxy" as const,
          label: "Accounts",
          checkedAt: "2026-09-03T11:59:00.000Z",
          accounts: pair,
        },
      ]);
      const emptyFallback = collectProviderUsageLimits(
        sourceOnlyDevin.instanceId,
        [sourceOnlyDevin],
        decoded,
        exactExpiryAt,
      );
      expect(emptyFallback?.accounts).toHaveLength(1);
      expect(emptyFallback?.accounts[0]).toMatchObject({
        id: "hub:devin-idle.json",
        usageProviderKind: "devin",
      });
      expect(emptyFallback?.accounts[0]?.limits.windows).toEqual([]);
    }

    // Pruned-only native beside readable source emits only the readable source (no duplicate empty native row).
    const staleNativeDevin = provider({
      ...legacyLocalDevin,
      usageLimits: {
        ...legacyLocalDevin.usageLimits!,
        credentialFingerprint: "fp-legacy",
      },
    });
    const staleNativeWithReadableSource = collectProviderUsageLimits(
      staleNativeDevin.instanceId,
      [staleNativeDevin],
      decodeUsageLimitSources([
        {
          id: UsageLimitSourceId.make("hub"),
          kind: "cliproxy" as const,
          label: "Accounts",
          checkedAt: "2026-09-03T11:58:00.000Z",
          accounts: [readableSourceAccount],
        },
      ]),
      exactExpiryAt,
    );
    expect(staleNativeWithReadableSource?.accounts).toHaveLength(1);
    expect(staleNativeWithReadableSource?.accounts[0]).toMatchObject({
      id: "hub:devin-live.json",
      usageProviderKind: "devin",
      plan: "Team",
      email: "shared@example.com",
    });
    expect(staleNativeWithReadableSource?.accounts[0]?.limits.windows.map((w) => w.id)).toEqual([
      "devin-daily",
      "devin-weekly",
    ]);

    // Retain the only email, plan and resetCredits from a stop-only or idle-only sibling across expiry in native, source and mixed placements.
    const evalTimes = [now, exactExpiryAt, expiredAt] as const;
    const stopWindow = {
      ...rateLimitOpus,
      resetsAt: "2026-09-03T12:20:00.000Z",
      modelIds: ["claude-opus"],
    };
    const idleWindow = {
      id: DEVIN_RATE_LIMIT_WINDOW_ID,
      kind: "session" as const,
      label: "Rate limit",
      usedPercent: 0,
      resetsAt: "2026-09-03T12:45:00.000Z",
    };

    for (const [labelCase, transientWindow, times] of [
      ["stop-only", stopWindow, evalTimes],
      ["idle-only", idleWindow, [now]],
    ] as const) {
      // 1) Native + Native (newer plan-only native paired with older metadata-bearing stop/idle native)
      const planOnlyNative = provider({
        instanceId: ProviderInstanceId.make("acpRegistry_devin_plan"),
        driver: ProviderDriverKind.make("acpRegistry"),
        usageProviderKind: "devin",
        displayName: "Devin Plan",
        auth: { status: "authenticated" },
        usageLimits: {
          checkedAt: "2026-09-03T11:58:00.000Z",
          credentialFingerprint: "fp-meta-expiry",
          windows: [dailyWindow],
        },
      });
      const metaTransientNative = provider({
        instanceId: ProviderInstanceId.make("acpRegistry_devin_meta"),
        driver: ProviderDriverKind.make("acpRegistry"),
        usageProviderKind: "devin",
        displayName: "Devin Meta",
        auth: { status: "authenticated", email: "meta@example.com", label: "Core" },
        usageLimits: {
          checkedAt: "2026-09-03T11:55:00.000Z",
          credentialFingerprint: "fp-meta-expiry",
          windows: [transientWindow],
          resetCredits: { availableCount: 3 },
        },
      });
      for (const pair of [
        [planOnlyNative, metaTransientNative],
        [metaTransientNative, planOnlyNative],
      ]) {
        for (const evalAt of times) {
          const pooled = collectLimitAccounts(
            new Map([
              [
                EnvironmentId.make("env-a"),
                { entry: { target: { label: "Local" } }, serverConfig: { providers: pair } },
              ],
            ]),
            evalAt,
          );
          expect(pooled, `${labelCase} native pooled @${evalAt}`).toHaveLength(1);
          expect(pooled[0]).toMatchObject({
            key: "env-a:acpRegistry_devin_plan",
            email: "meta@example.com",
            plan: "Core",
            redeem: {
              environmentId: "env-a",
              input: { instanceId: metaTransientNative.instanceId },
            },
          });
          expect(pooled[0]?.limits.resetCredits?.availableCount).toBe(3);

          const chat = collectProviderUsageLimits(pair[0]!.instanceId, pair, [], evalAt);
          expect(chat?.accounts, `${labelCase} native chat @${evalAt}`).toHaveLength(1);
          expect(chat?.accounts[0]).toMatchObject({
            id: "acpRegistry_devin_plan",
            email: "meta@example.com",
            plan: "Core",
            resetCreditInput: { instanceId: metaTransientNative.instanceId },
          });
          expect(chat?.accounts[0]?.limits.resetCredits?.availableCount).toBe(3);
        }
      }

      // 2) Source + Source (newer plan-only source paired with older metadata-bearing stop/idle source)
      const planOnlySource = {
        id: "devin-plan.json",
        driver: ProviderDriverKind.make("acpRegistry"),
        usageProviderKind: "devin" as const,
        usageLimits: {
          checkedAt: "2026-09-03T11:58:00.000Z",
          credentialFingerprint: "fp-meta-expiry",
          windows: [dailyWindow],
        },
      };
      const metaTransientSource = {
        id: "devin-meta.json",
        driver: ProviderDriverKind.make("acpRegistry"),
        usageProviderKind: "devin" as const,
        email: "meta@example.com",
        plan: "Core",
        usageLimits: {
          checkedAt: "2026-09-03T11:55:00.000Z",
          credentialFingerprint: "fp-meta-expiry",
          windows: [transientWindow],
          resetCredits: { availableCount: 3, nextCreditId: "meta-hub-credit" },
        },
      };
      for (const pair of [
        [planOnlySource, metaTransientSource],
        [metaTransientSource, planOnlySource],
      ]) {
        const decoded = decodeUsageLimitSources([
          {
            id: UsageLimitSourceId.make("hub"),
            kind: "cliproxy" as const,
            label: "Accounts",
            checkedAt: "2026-09-03T11:58:00.000Z",
            accounts: pair,
          },
        ]);
        for (const evalAt of times) {
          const pooled = collectLimitAccounts(
            new Map([
              [
                EnvironmentId.make("env-a"),
                {
                  entry: { target: { label: "Local" } },
                  serverConfig: { providers: [sourceOnlyDevin], usageLimitSources: decoded },
                },
              ],
            ]),
            evalAt,
          );
          expect(pooled, `${labelCase} source pooled @${evalAt}`).toHaveLength(1);
          expect(pooled[0]).toMatchObject({
            key: "devin:env-a:hub:devin-plan.json",
            email: "meta@example.com",
            plan: "Core",
            redeem: {
              environmentId: "env-a",
              input: {
                sourceId: "hub",
                accountId: "devin-meta.json",
                creditId: "meta-hub-credit",
              },
            },
          });
          expect(pooled[0]?.limits.resetCredits?.availableCount).toBe(3);

          const chat = collectProviderUsageLimits(
            sourceOnlyDevin.instanceId,
            [sourceOnlyDevin],
            decoded,
            evalAt,
          );
          expect(chat?.accounts, `${labelCase} source chat @${evalAt}`).toHaveLength(1);
          expect(chat?.accounts[0]).toMatchObject({
            id: "hub:devin-plan.json",
            email: "meta@example.com",
            plan: "Core",
            resetCreditInput: {
              sourceId: "hub",
              accountId: "devin-meta.json",
              creditId: "meta-hub-credit",
            },
          });
          expect(chat?.accounts[0]?.limits.resetCredits?.availableCount).toBe(3);
        }
      }

      // 3) Mixed: readable native + stop/idle metadata source, AND stop/idle metadata native + readable source
      const decodedMetaSource = decodeUsageLimitSources([
        {
          id: UsageLimitSourceId.make("hub"),
          kind: "cliproxy" as const,
          label: "Accounts",
          checkedAt: "2026-09-03T11:55:00.000Z",
          accounts: [metaTransientSource],
        },
      ]);
      const decodedPlanSource = decodeUsageLimitSources([
        {
          id: UsageLimitSourceId.make("hub"),
          kind: "cliproxy" as const,
          label: "Accounts",
          checkedAt: "2026-09-03T11:58:00.000Z",
          accounts: [planOnlySource],
        },
      ]);
      for (const evalAt of times) {
        const mixedNativePlanPool = collectLimitAccounts(
          new Map([
            [
              EnvironmentId.make("env-a"),
              {
                entry: { target: { label: "Local" } },
                serverConfig: {
                  providers: [planOnlyNative],
                  usageLimitSources: decodedMetaSource,
                },
              },
            ],
          ]),
          evalAt,
        );
        expect(mixedNativePlanPool).toHaveLength(1);
        expect(mixedNativePlanPool[0]).toMatchObject({
          key: "env-a:acpRegistry_devin_plan",
          email: "meta@example.com",
          plan: "Core",
          redeem: {
            environmentId: "env-a",
            input: {
              sourceId: "hub",
              accountId: "devin-meta.json",
              creditId: "meta-hub-credit",
            },
          },
        });
        expect(mixedNativePlanPool[0]?.limits.resetCredits?.availableCount).toBe(3);

        const mixedNativePlanChat = collectProviderUsageLimits(
          planOnlyNative.instanceId,
          [planOnlyNative],
          decodedMetaSource,
          evalAt,
        );
        expect(mixedNativePlanChat?.accounts).toHaveLength(1);
        expect(mixedNativePlanChat?.accounts[0]).toMatchObject({
          id: "acpRegistry_devin_plan",
          email: "meta@example.com",
          plan: "Core",
          resetCreditInput: {
            sourceId: "hub",
            accountId: "devin-meta.json",
            creditId: "meta-hub-credit",
          },
        });
        expect(mixedNativePlanChat?.accounts[0]?.limits.resetCredits?.availableCount).toBe(3);

        const mixedSourcePlanPool = collectLimitAccounts(
          new Map([
            [
              EnvironmentId.make("env-a"),
              {
                entry: { target: { label: "Local" } },
                serverConfig: {
                  providers: [metaTransientNative],
                  usageLimitSources: decodedPlanSource,
                },
              },
            ],
          ]),
          evalAt,
        );
        expect(mixedSourcePlanPool).toHaveLength(1);
        expect(mixedSourcePlanPool[0]).toMatchObject({
          email: "meta@example.com",
          plan: "Core",
          redeem: {
            environmentId: "env-a",
            input: { instanceId: metaTransientNative.instanceId },
          },
        });
        expect(mixedSourcePlanPool[0]?.limits.resetCredits?.availableCount).toBe(3);

        const mixedSourcePlanChat = collectProviderUsageLimits(
          metaTransientNative.instanceId,
          [metaTransientNative],
          decodedPlanSource,
          evalAt,
        );
        expect(mixedSourcePlanChat?.accounts).toHaveLength(1);
        expect(mixedSourcePlanChat?.accounts[0]).toMatchObject({
          email: "meta@example.com",
          plan: "Core",
          resetCreditInput: { instanceId: metaTransientNative.instanceId },
        });
        expect(mixedSourcePlanChat?.accounts[0]?.limits.resetCredits?.availableCount).toBe(3);
      }
    }

    // Shared UI visibility helper suppresses pruned-only placeholders beside readable siblings without hiding diagnostics or other workspaces.
    const envId = EnvironmentId.make("env-a");
    const readableNativeDevin = provider({
      instanceId: ProviderInstanceId.make("acpRegistry_devin_live"),
      driver: ProviderDriverKind.make("acpRegistry"),
      usageProviderKind: "devin",
      usageLimits: {
        checkedAt: "2026-09-03T11:58:00.000Z",
        credentialFingerprint: "fp-legacy",
        windows: [dailyWindow, weeklyExhausted],
      },
    });
    const failedSourceAccount = {
      id: "devin-failed.json",
      driver: ProviderDriverKind.make("acpRegistry"),
      usageProviderKind: "devin" as const,
      usageLimits: {
        checkedAt: "2026-09-03T11:59:00.000Z",
        credentialFingerprint: "fp-legacy",
        windows: [],
        unavailable: { reason: "probeFailed" as const, message: "502" },
      },
    };
    const originallyEmptySourceAccount = {
      id: "devin-empty.json",
      driver: ProviderDriverKind.make("acpRegistry"),
      usageProviderKind: "devin" as const,
      usageLimits: {
        checkedAt: "2026-09-03T11:59:00.000Z",
        credentialFingerprint: "fp-legacy",
        windows: [],
      },
    };
    const distinctWorkspacePruned = {
      id: "devin-ws2.json",
      driver: ProviderDriverKind.make("acpRegistry"),
      usageProviderKind: "devin" as const,
      workspaceId: "ws-2",
      usageLimits: {
        checkedAt: "2026-09-03T11:55:00.000Z",
        credentialFingerprint: "fp-other-ws",
        windows: [
          {
            ...rateLimitOpus,
            resetsAt: "2026-09-03T12:20:00.000Z",
          },
        ],
      },
    };
    const distinctWorkspaceLive = {
      id: "devin-ws1.json",
      driver: ProviderDriverKind.make("acpRegistry"),
      usageProviderKind: "devin" as const,
      workspaceId: "ws-1",
      usageLimits: {
        checkedAt: "2026-09-03T11:58:00.000Z",
        credentialFingerprint: "fp-other-ws",
        windows: [dailyWindow],
      },
    };
    const genericAcpProvider = provider({
      instanceId: ProviderInstanceId.make("acpRegistry_other"),
      driver: ProviderDriverKind.make("acpRegistry"),
      usageProviderKind: "acpRegistry",
      usageLimits: { checkedAt: "2026-09-03T11:58:00.000Z", windows: [] },
    });
    const visibilitySources = decodeUsageLimitSources([
      {
        id: UsageLimitSourceId.make("hub"),
        kind: "cliproxy" as const,
        label: "Accounts",
        checkedAt: "2026-09-03T11:59:00.000Z",
        accounts: [
          readableSourceAccount,
          rateLimitOnlySource,
          idleOnlySource,
          failedSourceAccount,
          originallyEmptySourceAccount,
          distinctWorkspaceLive,
          distinctWorkspacePruned,
        ],
      },
    ]);
    const visibilitySource = visibilitySources[0]!;
    const visibility = resolveDevinUsageLimitVisibility(
      new Map([
        [
          envId,
          {
            entry: { target: { label: "Local" } },
            serverConfig: {
              providers: [staleNativeDevin, readableNativeDevin, genericAcpProvider],
              usageLimitSources: visibilitySources,
            },
          },
        ],
      ]),
      exactExpiryAt,
    );
    expect(visibility.nativeState(envId, staleNativeDevin)).toEqual({
      state: "prunedEmpty",
      hasReadableSibling: true,
      suppressed: true,
    });
    expect(visibility.nativeState(envId, readableNativeDevin)).toEqual({
      state: "readable",
      hasReadableSibling: true,
      suppressed: false,
    });
    expect(visibility.nativeState(envId, genericAcpProvider)).toBeNull();
    expect(visibility.sourceState(envId, visibilitySource, visibilitySource.accounts[1]!)).toEqual({
      state: "prunedEmpty",
      hasReadableSibling: true,
      suppressed: true,
    });
    expect(visibility.sourceState(envId, visibilitySource, visibilitySource.accounts[2]!)).toEqual({
      state: "prunedEmpty",
      hasReadableSibling: true,
      suppressed: true,
    });
    expect(visibility.sourceState(envId, visibilitySource, visibilitySource.accounts[3]!)).toEqual({
      state: "diagnostic",
      hasReadableSibling: true,
      suppressed: false,
    });
    expect(visibility.sourceState(envId, visibilitySource, visibilitySource.accounts[4]!)).toEqual({
      state: "diagnostic",
      hasReadableSibling: true,
      suppressed: false,
    });
    // Separate workspace keeps its own visibility rather than being suppressed by ws-1.
    expect(visibility.sourceState(envId, visibilitySource, visibilitySource.accounts[6]!)).toEqual({
      state: "prunedEmpty",
      hasReadableSibling: false,
      suppressed: false,
    });

    // When only pruned-empty siblings exist for an identity, exactly one fallback stays visible.
    const aloneSources = decodeUsageLimitSources([
      {
        id: UsageLimitSourceId.make("hub"),
        kind: "cliproxy" as const,
        label: "Accounts",
        checkedAt: "2026-09-03T11:59:00.000Z",
        accounts: [rateLimitOnlySource, idleOnlySource],
      },
    ]);
    const aloneVisibility = resolveDevinUsageLimitVisibility(
      new Map([
        [
          envId,
          {
            entry: { target: { label: "Local" } },
            serverConfig: { providers: [], usageLimitSources: aloneSources },
          },
        ],
      ]),
      exactExpiryAt,
    );
    expect(
      aloneVisibility.sourceState(envId, aloneSources[0]!, aloneSources[0]!.accounts[0]!),
    ).toEqual({
      state: "prunedEmpty",
      hasReadableSibling: false,
      suppressed: true,
    });
    expect(
      aloneVisibility.sourceState(envId, aloneSources[0]!, aloneSources[0]!.accounts[1]!),
    ).toEqual({
      state: "prunedEmpty",
      hasReadableSibling: false,
      suppressed: false,
    });
  });

  it("merges matching readable Devin source plans and active failures into native reports before suppression", () => {
    const olderNativeDevin = provider({
      instanceId: ProviderInstanceId.make("acpRegistry_devin"),
      driver: ProviderDriverKind.make("acpRegistry"),
      usageProviderKind: "devin",
      displayName: "Devin",
      auth: { status: "authenticated", email: "shared@example.com" },
      usageLimits: {
        checkedAt: "2026-09-03T11:50:00.000Z",
        credentialFingerprint: "fp-shared",
        windows: [
          { ...dailyWindow, usedPercent: 85 },
          { ...weeklyExhausted, usedPercent: 81 },
        ],
        resetCredits: { availableCount: 3, nextCreditId: "native-credit" },
      },
    });
    const fresherDevinSource = [
      {
        id: UsageLimitSourceId.make("hub"),
        kind: "cliproxy" as const,
        label: "Accounts",
        checkedAt: "2026-09-03T11:58:00.000Z",
        error: "partial sync warning",
        accounts: [
          {
            id: "devin-hub",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin" as const,
            usageLimits: {
              checkedAt: "2026-09-03T11:58:00.000Z",
              credentialFingerprint: "fp-shared",
              windows: [
                { ...dailyWindow, usedPercent: 56 },
                { ...weeklyExhausted, usedPercent: 50 },
                {
                  ...rateLimitOpus,
                  resetsAt: "2026-09-03T12:45:00.000Z",
                  modelIds: ["swe-2"],
                },
              ],
              resetCredits: { availableCount: 2, nextCreditId: "hub-credit" },
            },
          },
        ],
      },
    ];

    const report = collectProviderUsageLimits(
      olderNativeDevin.instanceId,
      [olderNativeDevin],
      fresherDevinSource,
      now,
    );
    expect(report?.accounts).toHaveLength(1);
    expect(report?.accounts[0]).toMatchObject({
      id: "acpRegistry_devin",
      instanceId: olderNativeDevin.instanceId,
      driver: "acpRegistry",
      usageProviderKind: "devin",
      resetCreditInput: {
        sourceId: "hub",
        accountId: "devin-hub",
        creditId: "hub-credit",
      },
    });
    expect(report?.accounts[0]?.limits.checkedAt).toBe("2026-09-03T11:58:00.000Z");
    expect(report?.accounts[0]?.limits.resetCredits?.availableCount).toBe(2);
    expect(
      report?.accounts[0]?.limits.windows.map((w) => [w.id, w.usedPercent, w.modelIds]),
    ).toEqual([
      ["devin-daily", 56, undefined],
      ["devin-rate-limit", 100, ["swe-2"]],
      ["devin-weekly", 50, undefined],
    ]);
    expect(report?.notices).toEqual(["Accounts: partial sync warning"]);

    // Failed native does not suppress a matching readable Devin source.
    const failedNativeDevin = provider({
      ...olderNativeDevin,
      usageLimits: {
        checkedAt: "2026-09-03T11:59:00.000Z",
        credentialFingerprint: "fp-shared",
        windows: [],
        unavailable: { reason: "probeFailed" },
      },
    });
    const failedNativeReport = collectProviderUsageLimits(
      failedNativeDevin.instanceId,
      [failedNativeDevin],
      fresherDevinSource,
      now,
    );
    expect(failedNativeReport?.accounts.map((a) => a.id)).toEqual([
      "acpRegistry_devin",
      "hub:devin-hub",
    ]);
  });

  it("consolidates readable Devin sources sharing a fingerprint across hubs and single hubs in both orders", () => {
    const olderAccount = {
      id: "devin-hub-a.json",
      driver: ProviderDriverKind.make("acpRegistry"),
      usageProviderKind: "devin" as const,
      email: "shared@example.com",
      plan: "Core",
      usageLimits: {
        checkedAt: "2026-09-03T11:50:00.000Z",
        credentialFingerprint: "fp-shared",
        windows: [
          { ...dailyWindow, usedPercent: 85 },
          { ...weeklyExhausted, usedPercent: 81 },
          {
            ...rateLimitOpus,
            resetsAt: "2026-09-03T12:30:00.000Z",
            modelIds: ["claude-opus"],
          },
        ],
        resetCredits: { availableCount: 4, nextCreditId: "hub-a-credit" },
      },
    };
    const fresherAccount = {
      id: "devin-hub-b.json",
      driver: ProviderDriverKind.make("acpRegistry"),
      usageProviderKind: "devin" as const,
      plan: "Team",
      usageLimits: {
        checkedAt: "2026-09-03T11:58:00.000Z",
        credentialFingerprint: "fp-shared",
        windows: [
          { ...dailyWindow, usedPercent: 56 },
          { ...weeklyExhausted, usedPercent: 50 },
          {
            ...rateLimitOpus,
            resetsAt: "2026-09-03T12:45:00.000Z",
            modelIds: ["swe-2"],
          },
        ],
      },
    };

    const separateHubs = [
      {
        id: UsageLimitSourceId.make("hub-a"),
        kind: "cliproxy" as const,
        label: "Hub A",
        checkedAt: "2026-09-03T11:50:00.000Z",
        error: "hub-a sync warning",
        accounts: [olderAccount],
      },
      {
        id: UsageLimitSourceId.make("hub-b"),
        kind: "cliproxy" as const,
        label: "Hub B",
        checkedAt: "2026-09-03T11:58:00.000Z",
        accounts: [fresherAccount],
      },
    ];
    const singleHubOrders = [
      [
        {
          id: UsageLimitSourceId.make("hub-single"),
          kind: "cliproxy" as const,
          label: "Single Hub",
          checkedAt: "2026-09-03T11:58:00.000Z",
          accounts: [olderAccount, fresherAccount],
        },
      ],
      [
        {
          id: UsageLimitSourceId.make("hub-single"),
          kind: "cliproxy" as const,
          label: "Single Hub",
          checkedAt: "2026-09-03T11:58:00.000Z",
          accounts: [fresherAccount, olderAccount],
        },
      ],
    ];
    const sourceOnlyDevin = provider({
      instanceId: ProviderInstanceId.make("acpRegistry_devin"),
      driver: ProviderDriverKind.make("acpRegistry"),
      usageProviderKind: "devin",
      displayName: "Devin",
      auth: { status: "authenticated", email: "shared@example.com" },
    });
    const failedNativeDevin = provider({
      ...sourceOnlyDevin,
      usageLimits: {
        checkedAt: "2026-09-03T11:59:00.000Z",
        credentialFingerprint: "fp-shared",
        windows: [],
        unavailable: { reason: "probeFailed", message: "Auth expired" },
      },
    });
    const readableNativeDevin = provider({
      ...sourceOnlyDevin,
      usageLimits: {
        checkedAt: "2026-09-03T11:45:00.000Z",
        credentialFingerprint: "fp-shared",
        windows: [{ ...dailyWindow, usedPercent: 90 }],
        resetCredits: { availableCount: 1, nextCreditId: "native-credit" },
      },
    });

    const sourceFixtures = [
      {
        expectedHubId: "hub-b",
        expectedSourceLabel: "Hub B",
        expectedCreditSourceId: "hub-a",
        expectedNotices: ["Hub A: hub-a sync warning"],
        sources: separateHubs,
      },
      {
        expectedHubId: "hub-b",
        expectedSourceLabel: "Hub B",
        expectedCreditSourceId: "hub-a",
        expectedNotices: ["Hub A: hub-a sync warning"],
        sources: separateHubs.toReversed(),
      },
      {
        expectedHubId: "hub-single",
        expectedSourceLabel: "Single Hub",
        expectedCreditSourceId: "hub-single",
        expectedNotices: [],
        sources: singleHubOrders[0]!,
      },
      {
        expectedHubId: "hub-single",
        expectedSourceLabel: "Single Hub",
        expectedCreditSourceId: "hub-single",
        expectedNotices: [],
        sources: singleHubOrders[1]!,
      },
    ];

    for (const {
      expectedHubId,
      expectedSourceLabel,
      expectedCreditSourceId,
      expectedNotices,
      sources: rawSources,
    } of sourceFixtures) {
      const decodedSources = decodeUsageLimitSources(rawSources);
      const presentations = new Map([
        [
          EnvironmentId.make("env-a"),
          {
            entry: { target: { label: "Local" } },
            serverConfig: { providers: [sourceOnlyDevin], usageLimitSources: decodedSources },
          },
        ],
      ]);

      const accounts = collectLimitAccounts(presentations, now);
      expect(accounts).toHaveLength(1);
      expect(accounts[0]).toMatchObject({
        key: `devin:env-a:${expectedHubId}:devin-hub-b.json`,
        sourceLabel: expectedSourceLabel,
        driver: "acpRegistry",
        usageProviderKind: "devin",
        email: "shared@example.com",
        plan: "Team",
        redeem: {
          environmentId: "env-a",
          input: {
            sourceId: expectedCreditSourceId,
            accountId: "devin-hub-a.json",
            creditId: "hub-a-credit",
          },
        },
      });
      expect(accounts[0]?.limits.checkedAt).toBe("2026-09-03T11:58:00.000Z");
      expect(accounts[0]?.limits.resetCredits?.availableCount).toBe(4);
      expect(
        accounts[0]?.limits.windows.map((w) => [w.id, w.usedPercent, w.modelIds, w.resetsAt]),
      ).toEqual([
        ["devin-daily", 56, undefined, dailyWindow.resetsAt],
        ["devin-rate-limit", 100, ["claude-opus", "swe-2"], "2026-09-03T12:45:00.000Z"],
        ["devin-weekly", 50, undefined, weeklyExhausted.resetsAt],
      ]);

      const pools = collectLimitPools(accounts, now);
      expect(pools).toHaveLength(1);
      expect(pools[0]).toMatchObject({ driver: "acpRegistry", usageProviderKind: "devin" });
      expect(pools[0]?.accounts).toHaveLength(1);
      expect(pools[0]?.windows.map((w) => [w.id, w.usedPercent])).toEqual([
        ["devin-daily", 56],
        ["devin-rate-limit", 100],
        ["devin-weekly", 50],
      ]);

      const sourceOnlyReport = collectProviderUsageLimits(
        sourceOnlyDevin.instanceId,
        [sourceOnlyDevin],
        decodedSources,
        now,
      );
      expect(sourceOnlyReport?.accounts).toHaveLength(1);
      expect(sourceOnlyReport?.accounts[0]).toMatchObject({
        id: `${expectedHubId}:devin-hub-b.json`,
        driver: "acpRegistry",
        usageProviderKind: "devin",
        email: "shared@example.com",
        plan: "Team",
        resetCreditInput: {
          sourceId: expectedCreditSourceId,
          accountId: "devin-hub-a.json",
          creditId: "hub-a-credit",
        },
      });
      expect(sourceOnlyReport?.accounts[0]?.limits.checkedAt).toBe("2026-09-03T11:58:00.000Z");
      expect(sourceOnlyReport?.accounts[0]?.limits.resetCredits?.availableCount).toBe(4);
      expect(
        sourceOnlyReport?.accounts[0]?.limits.windows.map((w) => [
          w.id,
          w.usedPercent,
          w.modelIds,
          w.resetsAt,
        ]),
      ).toEqual([
        ["devin-daily", 56, undefined, dailyWindow.resetsAt],
        ["devin-rate-limit", 100, ["claude-opus", "swe-2"], "2026-09-03T12:45:00.000Z"],
        ["devin-weekly", 50, undefined, weeklyExhausted.resetsAt],
      ]);
      expect(sourceOnlyReport?.notices).toEqual(expectedNotices);

      // Failed native probe remains visible beside the single consolidated readable source.
      const failedNativePresentations = new Map([
        [
          EnvironmentId.make("env-a"),
          {
            entry: { target: { label: "Local" } },
            serverConfig: { providers: [failedNativeDevin], usageLimitSources: decodedSources },
          },
        ],
      ]);
      expect(collectLimitAccounts(failedNativePresentations, now)).toHaveLength(1);
      const failedNativeReport = collectProviderUsageLimits(
        failedNativeDevin.instanceId,
        [failedNativeDevin],
        decodedSources,
        now,
      );
      expect(failedNativeReport?.accounts.map((a) => a.id)).toEqual([
        "acpRegistry_devin",
        `${expectedHubId}:devin-hub-b.json`,
      ]);
      expect(failedNativeReport?.accounts[0]?.limits.unavailable).toEqual({
        reason: "probeFailed",
        message: "Auth expired",
      });
      expect(failedNativeReport?.accounts[0]?.resetCreditInput).toEqual({
        instanceId: failedNativeDevin.instanceId,
      });
      expect(failedNativeReport?.accounts[1]?.limits.resetCredits?.availableCount).toBe(4);
      expect(
        failedNativeReport?.accounts[1]?.limits.windows.map((w) => [
          w.id,
          w.usedPercent,
          w.modelIds,
        ]),
      ).toEqual([
        ["devin-daily", 56, undefined],
        ["devin-rate-limit", 100, ["claude-opus", "swe-2"]],
        ["devin-weekly", 50, undefined],
      ]);

      // Readable native preserves native routing while absorbing freshest source plan, email, failures and hub credits.
      const readableNativeWithoutEmail = provider({
        ...readableNativeDevin,
        auth: { status: "unknown" },
      });
      const readableNativeReport = collectProviderUsageLimits(
        readableNativeWithoutEmail.instanceId,
        [readableNativeWithoutEmail],
        decodedSources,
        now,
      );
      expect(readableNativeReport?.accounts).toHaveLength(1);
      expect(readableNativeReport?.accounts[0]).toMatchObject({
        id: "acpRegistry_devin",
        instanceId: readableNativeWithoutEmail.instanceId,
        driver: "acpRegistry",
        usageProviderKind: "devin",
        email: "shared@example.com",
        plan: "Team",
        resetCreditInput: {
          sourceId: expectedCreditSourceId,
          accountId: "devin-hub-a.json",
          creditId: "hub-a-credit",
        },
      });
      expect(readableNativeReport?.accounts[0]?.limits.checkedAt).toBe("2026-09-03T11:58:00.000Z");
      expect(readableNativeReport?.accounts[0]?.limits.resetCredits?.availableCount).toBe(4);
      expect(
        readableNativeReport?.accounts[0]?.limits.windows.map((w) => [
          w.id,
          w.usedPercent,
          w.modelIds,
        ]),
      ).toEqual([
        ["devin-daily", 56, undefined],
        ["devin-rate-limit", 100, ["claude-opus", "swe-2"]],
        ["devin-weekly", 50, undefined],
      ]);
    }

    // Equal timestamps across hubs resolve deterministically in both input orders.
    const tiedHubs = [
      {
        ...separateHubs[0]!,
        checkedAt: "2026-09-03T11:58:00.000Z",
        accounts: [
          {
            ...olderAccount,
            usageLimits: {
              ...olderAccount.usageLimits,
              checkedAt: "2026-09-03T11:58:00.000Z",
            },
          },
        ],
      },
      separateHubs[1]!,
    ];
    for (const rawTied of [tiedHubs, tiedHubs.toReversed()]) {
      const decodedTied = decodeUsageLimitSources(rawTied);
      const tiedAccounts = collectLimitAccounts(
        new Map([
          [
            EnvironmentId.make("env-a"),
            {
              entry: { target: { label: "Local" } },
              serverConfig: { providers: [sourceOnlyDevin], usageLimitSources: decodedTied },
            },
          ],
        ]),
        now,
      );
      expect(tiedAccounts).toHaveLength(1);
      expect(tiedAccounts[0]).toMatchObject({
        key: "devin:env-a:hub-a:devin-hub-a.json",
        sourceLabel: "Hub A",
        plan: "Core",
        email: "shared@example.com",
      });
      expect(tiedAccounts[0]?.limits.windows.find((w) => w.id === "devin-daily")?.usedPercent).toBe(
        85,
      );

      const tiedReport = collectProviderUsageLimits(
        sourceOnlyDevin.instanceId,
        [sourceOnlyDevin],
        decodedTied,
        now,
      );
      expect(tiedReport?.accounts).toHaveLength(1);
      expect(tiedReport?.accounts[0]).toMatchObject({
        id: "hub-a:devin-hub-a.json",
        plan: "Core",
        email: "shared@example.com",
      });
      expect(
        tiedReport?.accounts[0]?.limits.windows.find((w) => w.id === "devin-daily")?.usedPercent,
      ).toBe(85);
    }

    // Genuine diagnostic sources (probeFailed, unsupported, originally empty) remain visible beside a readable native.
    for (const diagnosticLimits of [
      {
        checkedAt: "2026-09-03T11:59:00.000Z",
        credentialFingerprint: "fp-shared",
        windows: [],
        unavailable: { reason: "probeFailed" as const, message: "Hub 502" },
      },
      {
        checkedAt: "2026-09-03T11:59:00.000Z",
        credentialFingerprint: "fp-shared",
        windows: [],
        unavailable: { reason: "unsupported" as const },
      },
      {
        checkedAt: "2026-09-03T11:59:00.000Z",
        credentialFingerprint: "fp-shared",
        windows: [],
      },
    ]) {
      const diagnosticSources = decodeUsageLimitSources([
        {
          id: UsageLimitSourceId.make("hub-diag"),
          kind: "cliproxy" as const,
          label: "Hub Diag",
          checkedAt: "2026-09-03T11:59:00.000Z",
          accounts: [
            {
              id: "devin-diag.json",
              driver: ProviderDriverKind.make("acpRegistry"),
              usageProviderKind: "devin" as const,
              email: "shared@example.com",
              usageLimits: diagnosticLimits,
            },
          ],
        },
      ]);
      const diagReport = collectProviderUsageLimits(
        readableNativeDevin.instanceId,
        [readableNativeDevin],
        diagnosticSources,
        now,
      );
      expect(diagReport?.accounts.map((a) => a.id)).toEqual([
        "acpRegistry_devin",
        "hub-diag:devin-diag.json",
      ]);
      expect(diagReport?.accounts[1]?.limits.unavailable).toEqual(diagnosticLimits.unavailable);

      // Diagnostic source beside readable source also remains visible in both input orders.
      for (const pair of [
        [fresherAccount, diagnosticSources[0]!.accounts[0]!],
        [diagnosticSources[0]!.accounts[0]!, fresherAccount],
      ]) {
        const paired = decodeUsageLimitSources([
          {
            id: UsageLimitSourceId.make("hub-diag"),
            kind: "cliproxy" as const,
            label: "Hub Diag",
            checkedAt: "2026-09-03T11:59:00.000Z",
            accounts: pair,
          },
        ]);
        const pairedReport = collectProviderUsageLimits(
          sourceOnlyDevin.instanceId,
          [sourceOnlyDevin],
          paired,
          now,
        );
        expect(pairedReport?.accounts.map((a) => a.id)).toEqual([
          "hub-diag:devin-hub-b.json",
          "hub-diag:devin-diag.json",
        ]);
      }
    }

    // Genuine failed native stays visible beside a readable native duplicate in both input orders.
    for (const pair of [
      [readableNativeDevin, failedNativeDevin],
      [failedNativeDevin, readableNativeDevin],
    ]) {
      const pairWithDistinctIds = [
        pair[0]!,
        provider({
          ...pair[1]!,
          instanceId: ProviderInstanceId.make("acpRegistry_devin_secondary"),
        }),
      ];
      const nativeDiagReport = collectProviderUsageLimits(
        pairWithDistinctIds[0]!.instanceId,
        pairWithDistinctIds,
        [],
        now,
      );
      expect(nativeDiagReport?.accounts).toHaveLength(2);
      expect(nativeDiagReport?.accounts[0]?.limits.unavailable).toBeUndefined();
      expect(nativeDiagReport?.accounts[1]?.limits.unavailable).toEqual({
        reason: "probeFailed",
        message: "Auth expired",
      });
    }

    // Permute 3 Devin sources (positive, zero/missing-ID, omitted) across native-backed and source-only groups.
    const permuteSources = <T>(items: readonly [T, T, T]): ReadonlyArray<readonly [T, T, T]> => [
      [items[0], items[1], items[2]],
      [items[0], items[2], items[1]],
      [items[1], items[0], items[2]],
      [items[1], items[2], items[0]],
      [items[2], items[0], items[1]],
      [items[2], items[1], items[0]],
    ];
    const devinHubOldPos = {
      id: UsageLimitSourceId.make("hub-old"),
      kind: "cliproxy" as const,
      label: "Hub Old",
      checkedAt: "2026-09-03T11:30:00.000Z",
      accounts: [
        {
          id: "devin-old.json",
          driver: ProviderDriverKind.make("acpRegistry"),
          usageProviderKind: "devin" as const,
          email: "shared@example.com",
          plan: "Core",
          usageLimits: {
            checkedAt: "2026-09-03T11:30:00.000Z",
            credentialFingerprint: "fp-shared",
            windows: [{ ...dailyWindow, usedPercent: 35 }],
            resetCredits: { availableCount: 1, nextCreditId: "old-devin-hub-credit" },
          },
        },
      ],
    };
    const devinHubOmitted = {
      id: UsageLimitSourceId.make("hub-omitted"),
      kind: "cliproxy" as const,
      label: "Hub Omitted",
      checkedAt: "2026-09-03T11:59:00.000Z",
      accounts: [
        {
          id: "devin-omitted.json",
          driver: ProviderDriverKind.make("acpRegistry"),
          usageProviderKind: "devin" as const,
          usageLimits: {
            checkedAt: "2026-09-03T11:59:00.000Z",
            credentialFingerprint: "fp-shared",
            windows: [{ ...dailyWindow, usedPercent: 40 }],
          },
        },
      ],
    };
    for (const [newerBalance, expectedCount] of [
      [{ availableCount: 0 }, 0],
      [{ availableCount: 0, nextCreditId: "zero-devin-id" }, 0],
      [{ availableCount: 2 }, 2],
    ] as const) {
      const devinHubNewer = {
        id: UsageLimitSourceId.make("hub-new"),
        kind: "cliproxy" as const,
        label: "Hub New",
        checkedAt: "2026-09-03T11:50:00.000Z",
        accounts: [
          {
            id: "devin-new.json",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin" as const,
            usageLimits: {
              checkedAt: "2026-09-03T11:50:00.000Z",
              credentialFingerprint: "fp-shared",
              windows: [{ ...dailyWindow, usedPercent: 45 }],
              resetCredits: newerBalance,
            },
          },
        ],
      };
      for (const ordered of permuteSources([devinHubOldPos, devinHubNewer, devinHubOmitted])) {
        const decoded = decodeUsageLimitSources(ordered);
        // Native-backed: falls back to native instance, never resurrects older hub credit ID.
        const nativeBacked = provider({
          ...readableNativeDevin,
          usageLimits: {
            ...readableNativeDevin.usageLimits!,
            checkedAt: "2026-09-03T11:45:00.000Z",
            resetCredits: { availableCount: 2 },
          },
        });
        const pooledNative = collectLimitAccounts(
          new Map([
            [
              EnvironmentId.make("env-a"),
              {
                entry: { target: { label: "Local" } },
                serverConfig: { providers: [nativeBacked], usageLimitSources: decoded },
              },
            ],
          ]),
          now,
        );
        expect(pooledNative).toHaveLength(1);
        expect(pooledNative[0]?.limits.resetCredits?.availableCount).toBe(expectedCount);
        expect(pooledNative[0]?.redeem?.input).toEqual({ instanceId: nativeBacked.instanceId });

        const reportNative = collectProviderUsageLimits(
          nativeBacked.instanceId,
          [nativeBacked],
          decoded,
          now,
        );
        expect(reportNative?.accounts).toHaveLength(1);
        expect(reportNative?.accounts[0]?.limits.resetCredits?.availableCount).toBe(expectedCount);
        expect(reportNative?.accounts[0]?.resetCreditInput).toEqual({
          instanceId: nativeBacked.instanceId,
        });

        // Source-only: preserves balance and omits redemption (no stale hub target).
        const pooledSource = collectLimitAccounts(
          new Map([
            [
              EnvironmentId.make("env-a"),
              {
                entry: { target: { label: "Local" } },
                serverConfig: { providers: [sourceOnlyDevin], usageLimitSources: decoded },
              },
            ],
          ]),
          now,
        );
        expect(pooledSource).toHaveLength(1);
        expect(pooledSource[0]?.limits.resetCredits?.availableCount).toBe(expectedCount);
        expect(pooledSource[0]?.redeem).toBeNull();

        const reportSource = collectProviderUsageLimits(
          sourceOnlyDevin.instanceId,
          [sourceOnlyDevin],
          decoded,
          now,
        );
        expect(reportSource?.accounts).toHaveLength(1);
        expect(reportSource?.accounts[0]?.limits.resetCredits?.availableCount).toBe(expectedCount);
        expect(reportSource?.accounts[0]?.resetCreditInput).toBeUndefined();
      }
    }

    // Genuine diagnostic containing an active scoped stop contributes ONLY the active stop to pools while retaining diagnostic visibility and excluding unavailable plan windows.
    const diagStopResetAt = "2026-09-03T12:20:00.000Z";
    const diagStopExpiredAt = Date.parse(diagStopResetAt);
    const diagActiveStopLimits = {
      checkedAt: "2026-09-03T11:59:00.000Z",
      credentialFingerprint: "fp-shared",
      windows: [
        { ...dailyWindow, usedPercent: 99 },
        {
          ...rateLimitOpus,
          resetsAt: diagStopResetAt,
          modelIds: ["claude-opus"],
        },
      ],
      unavailable: { reason: "probeFailed" as const, message: "Upstream 503" },
    };
    const diagNativeWithStop = provider({
      ...sourceOnlyDevin,
      instanceId: ProviderInstanceId.make("acpRegistry_devin_diag_stop"),
      usageLimits: diagActiveStopLimits,
    });
    const diagSourceWithStop = decodeUsageLimitSources([
      {
        id: UsageLimitSourceId.make("hub-diag-stop"),
        kind: "cliproxy" as const,
        label: "Hub Diag Stop",
        checkedAt: "2026-09-03T11:59:00.000Z",
        accounts: [
          {
            id: "devin-diag-stop.json",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin" as const,
            email: "shared@example.com",
            usageLimits: diagActiveStopLimits,
          },
        ],
      },
    ]);

    // Standalone diagnostic with active stop (native and source): active stop appears in pool without unavailable plan quota; disappears at expiry.
    for (const [providersArg, sourcesArg] of [
      [[diagNativeWithStop], []],
      [[sourceOnlyDevin], diagSourceWithStop],
    ] as const) {
      const activePool = collectLimitAccounts(
        new Map([
          [
            EnvironmentId.make("env-a"),
            {
              entry: { target: { label: "Local" } },
              serverConfig: { providers: providersArg, usageLimitSources: sourcesArg },
            },
          ],
        ]),
        now,
      );
      expect(activePool).toHaveLength(1);
      expect(activePool[0]?.limits.unavailable).toBeUndefined();
      expect(activePool[0]?.limits.windows.map((w) => [w.id, w.modelIds])).toEqual([
        ["devin-rate-limit", ["claude-opus"]],
      ]);

      const vis = resolveDevinUsageLimitVisibility(
        new Map([
          [
            EnvironmentId.make("env-a"),
            {
              entry: { target: { label: "Local" } },
              serverConfig: { providers: providersArg, usageLimitSources: sourcesArg },
            },
          ],
        ]),
        now,
      );
      if (sourcesArg.length === 0) {
        expect(vis.nativeState(EnvironmentId.make("env-a"), diagNativeWithStop)).toEqual({
          state: "diagnostic",
          hasReadableSibling: false,
          suppressed: false,
        });
      } else {
        expect(
          vis.sourceState(
            EnvironmentId.make("env-a"),
            diagSourceWithStop[0]!,
            diagSourceWithStop[0]!.accounts[0]!,
          ),
        ).toEqual({
          state: "diagnostic",
          hasReadableSibling: false,
          suppressed: false,
        });
      }

      const expiredPool = collectLimitAccounts(
        new Map([
          [
            EnvironmentId.make("env-a"),
            {
              entry: { target: { label: "Local" } },
              serverConfig: { providers: providersArg, usageLimitSources: sourcesArg },
            },
          ],
        ]),
        diagStopExpiredAt,
      );
      expect(expiredPool).toHaveLength(0);

      const chatDiag = collectProviderUsageLimits(
        providersArg[0]!.instanceId,
        providersArg,
        sourcesArg,
        now,
      );
      expect(chatDiag?.accounts).toHaveLength(1);
      expect(chatDiag?.accounts[0]?.limits.unavailable).toEqual({
        reason: "probeFailed",
        message: "Upstream 503",
      });
      expect(chatDiag?.accounts[0]?.limits.windows.map((w) => [w.id, w.modelIds])).toEqual([
        ["devin-rate-limit", ["claude-opus"]],
      ]);
    }

    // Readable sibling + diagnostic sibling with active stop (mixed placements): pool merges active stop without unavailable 99% plan window; expiry removes only the stop.
    const readablePlanOnlySource = decodeUsageLimitSources([
      {
        id: UsageLimitSourceId.make("hub-live"),
        kind: "cliproxy" as const,
        label: "Hub Live",
        checkedAt: "2026-09-03T11:58:00.000Z",
        accounts: [
          {
            id: "devin-live.json",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin" as const,
            email: "shared@example.com",
            usageLimits: {
              checkedAt: "2026-09-03T11:58:00.000Z",
              credentialFingerprint: "fp-shared",
              windows: [{ ...dailyWindow, usedPercent: 25 }],
            },
          },
        ],
      },
    ]);
    for (const [providersArg, sourcesArg, expectedKey] of [
      [[readableNativeDevin], diagSourceWithStop, "env-a:acpRegistry_devin"],
      [[diagNativeWithStop], readablePlanOnlySource, "devin:env-a:hub-live:devin-live.json"],
    ] as const) {
      const mergedActivePool = collectLimitAccounts(
        new Map([
          [
            EnvironmentId.make("env-a"),
            {
              entry: { target: { label: "Local" } },
              serverConfig: { providers: providersArg, usageLimitSources: sourcesArg },
            },
          ],
        ]),
        now,
      );
      expect(mergedActivePool).toHaveLength(1);
      expect(mergedActivePool[0]?.key).toBe(expectedKey);
      expect(mergedActivePool[0]?.limits.unavailable).toBeUndefined();
      expect(
        mergedActivePool[0]?.limits.windows.map((w) => [w.id, w.usedPercent, w.modelIds]),
      ).toEqual([
        ["devin-daily", expectedKey.startsWith("env-a:") ? 90 : 25, undefined],
        ["devin-rate-limit", 100, ["claude-opus"]],
      ]);

      const mergedExpiredPool = collectLimitAccounts(
        new Map([
          [
            EnvironmentId.make("env-a"),
            {
              entry: { target: { label: "Local" } },
              serverConfig: { providers: providersArg, usageLimitSources: sourcesArg },
            },
          ],
        ]),
        diagStopExpiredAt,
      );
      expect(mergedExpiredPool).toHaveLength(1);
      expect(mergedExpiredPool[0]?.limits.windows.map((w) => [w.id, w.usedPercent])).toEqual([
        ["devin-daily", expectedKey.startsWith("env-a:") ? 90 : 25],
      ]);

      const mergedChat = collectProviderUsageLimits(
        providersArg[0]!.instanceId,
        providersArg,
        sourcesArg,
        now,
      );
      expect(mergedChat?.accounts).toHaveLength(2);
      const diagChatRow = mergedChat?.accounts.find(
        (a) => a.limits.unavailable?.reason === "probeFailed",
      );
      expect(diagChatRow?.limits.unavailable).toEqual({
        reason: "probeFailed",
        message: "Upstream 503",
      });
      expect(diagChatRow?.limits.windows).toEqual([]);
      const readableChatRow = mergedChat?.accounts.find((a) => a.limits.unavailable === undefined);
      expect(readableChatRow?.limits.windows.map((w) => [w.id, w.usedPercent, w.modelIds])).toEqual(
        [
          ["devin-daily", expectedKey.startsWith("env-a:") ? 90 : 25, undefined],
          ["devin-rate-limit", 100, ["claude-opus"]],
        ],
      );
    }

    // Same-side readable + diagnostic-with-stop (native+native and source+source) in both orders.
    for (const pair of [
      [readableNativeDevin, diagNativeWithStop],
      [diagNativeWithStop, readableNativeDevin],
    ]) {
      const sameNativePool = collectLimitAccounts(
        new Map([
          [
            EnvironmentId.make("env-a"),
            { entry: { target: { label: "Local" } }, serverConfig: { providers: pair } },
          ],
        ]),
        now,
      );
      expect(sameNativePool).toHaveLength(1);
      expect(sameNativePool[0]?.limits.unavailable).toBeUndefined();
      expect(
        sameNativePool[0]?.limits.windows.map((w) => [w.id, w.usedPercent, w.modelIds]),
      ).toEqual([
        ["devin-daily", 90, undefined],
        ["devin-rate-limit", 100, ["claude-opus"]],
      ]);
      const sameNativeExpiredPool = collectLimitAccounts(
        new Map([
          [
            EnvironmentId.make("env-a"),
            { entry: { target: { label: "Local" } }, serverConfig: { providers: pair } },
          ],
        ]),
        diagStopExpiredAt,
      );
      expect(sameNativeExpiredPool[0]?.limits.windows.map((w) => [w.id, w.usedPercent])).toEqual([
        ["devin-daily", 90],
      ]);
    }
    for (const pair of [
      [readablePlanOnlySource[0]!, diagSourceWithStop[0]!],
      [diagSourceWithStop[0]!, readablePlanOnlySource[0]!],
    ]) {
      const sameSourcePool = collectLimitAccounts(
        new Map([
          [
            EnvironmentId.make("env-a"),
            {
              entry: { target: { label: "Local" } },
              serverConfig: { providers: [sourceOnlyDevin], usageLimitSources: pair },
            },
          ],
        ]),
        now,
      );
      expect(sameSourcePool).toHaveLength(1);
      expect(sameSourcePool[0]?.limits.unavailable).toBeUndefined();
      expect(
        sameSourcePool[0]?.limits.windows.map((w) => [w.id, w.usedPercent, w.modelIds]),
      ).toEqual([
        ["devin-daily", 25, undefined],
        ["devin-rate-limit", 100, ["claude-opus"]],
      ]);
    }
  });

  it("preserves explicit generic ACP devin-rate-limit windows and metadata while Devin still prunes idle and expired failures", () => {
    for (const percent of [0, 25, 75, 100] as const) {
      const genericWindow = {
        id: DEVIN_RATE_LIMIT_WINDOW_ID,
        kind: "weekly" as const,
        label: "Partner Rate Limit",
        usedPercent: percent,
        resetsAt: "2026-09-03T11:30:00.000Z",
        windowDurationMins: 10080,
        modelIds: ["partner-model"],
        providerIds: ["partner"],
      };
      const genericNative = provider({
        instanceId: ProviderInstanceId.make("acpRegistry_generic"),
        driver: ProviderDriverKind.make("acpRegistry"),
        usageProviderKind: "acpRegistry",
        displayName: "Generic ACP",
        auth: { status: "authenticated", email: "generic@example.com" },
        usageLimits: {
          checkedAt: "2026-09-03T11:55:00.000Z",
          windows: [genericWindow],
        },
      });
      const genericSource = decodeUsageLimitSources([
        {
          id: UsageLimitSourceId.make("hub"),
          kind: "cliproxy" as const,
          label: "Hub",
          checkedAt: "2026-09-03T11:55:00.000Z",
          accounts: [
            {
              id: "generic-hub.json",
              driver: ProviderDriverKind.make("acpRegistry"),
              usageProviderKind: "acpRegistry" as const,
              email: "generic-hub@example.com",
              usageLimits: {
                checkedAt: "2026-09-03T11:55:00.000Z",
                windows: [genericWindow],
              },
            },
          ],
        },
      ]);

      const presentations = new Map([
        [
          EnvironmentId.make("env-a"),
          {
            entry: { target: { label: "Local" } },
            serverConfig: { providers: [genericNative], usageLimitSources: genericSource },
          },
        ],
      ]);
      const accounts = collectLimitAccounts(presentations, now);
      expect(accounts).toHaveLength(2);
      for (const account of accounts) {
        expect(account.usageProviderKind).toBe("acpRegistry");
        expect(account.limits.windows).toEqual([genericWindow]);
      }

      const pools = collectLimitPools(accounts, now);
      expect(pools).toHaveLength(1);
      expect(pools[0]).toMatchObject({ driver: "acpRegistry", usageProviderKind: "acpRegistry" });
      expect(pools[0]?.windows).toHaveLength(1);
      expect(pools[0]?.windows[0]).toMatchObject({
        id: DEVIN_RATE_LIMIT_WINDOW_ID,
        kind: "weekly",
        label: "Partner Rate Limit",
        usedPercent: percent,
        remainingPercent: 100 - percent,
      });

      const report = collectProviderUsageLimits(
        genericNative.instanceId,
        [genericNative],
        genericSource,
        now,
      );
      expect(report?.accounts).toHaveLength(2);
      for (const row of report?.accounts ?? []) {
        expect(row.usageProviderKind).toBe("acpRegistry");
        expect(row.limits.windows).toEqual([genericWindow]);
      }
    }

    // Duplicate explicit generic ACP readings keep the fresher ordinary window and metadata in both orders.
    const olderGeneric = provider({
      instanceId: ProviderInstanceId.make("acpRegistry_generic_old"),
      driver: ProviderDriverKind.make("acpRegistry"),
      usageProviderKind: "acpRegistry",
      auth: { status: "authenticated", email: "dup-generic@example.com" },
      usageLimits: {
        checkedAt: "2026-09-03T11:50:00.000Z",
        windows: [
          {
            id: DEVIN_RATE_LIMIT_WINDOW_ID,
            kind: "weekly",
            label: "Partner Rate Limit",
            usedPercent: 75,
            windowDurationMins: 10080,
            providerIds: ["partner"],
          },
        ],
      },
    });
    const fresherGeneric = provider({
      instanceId: ProviderInstanceId.make("acpRegistry_generic_new"),
      driver: ProviderDriverKind.make("acpRegistry"),
      usageProviderKind: "acpRegistry",
      auth: { status: "authenticated", email: "dup-generic@example.com" },
      usageLimits: {
        checkedAt: "2026-09-03T11:58:00.000Z",
        windows: [
          {
            id: DEVIN_RATE_LIMIT_WINDOW_ID,
            kind: "weekly",
            label: "Partner Rate Limit",
            usedPercent: 25,
            windowDurationMins: 10080,
            providerIds: ["partner"],
          },
        ],
      },
    });
    for (const pair of [
      [olderGeneric, fresherGeneric],
      [fresherGeneric, olderGeneric],
    ]) {
      const presentations = new Map([
        [
          EnvironmentId.make("env-a"),
          { entry: { target: { label: "Local" } }, serverConfig: { providers: pair } },
        ],
      ]);
      const accounts = collectLimitAccounts(presentations, now);
      expect(accounts).toHaveLength(1);
      expect(accounts[0]?.limits.windows).toEqual(fresherGeneric.usageLimits?.windows);
      const pools = collectLimitPools(accounts, now);
      expect(pools[0]?.windows[0]).toMatchObject({
        id: DEVIN_RATE_LIMIT_WINDOW_ID,
        kind: "weekly",
        usedPercent: 25,
      });
      const report = collectProviderUsageLimits(pair[0]!.instanceId, pair, [], now);
      expect(report?.accounts).toHaveLength(1);
      expect(report?.accounts[0]?.limits.windows).toEqual(fresherGeneric.usageLimits?.windows);
    }

    // Resolved Devin still discards idle (<100%) and expired devin-rate-limit windows in all three layers.
    const devinWithIdleAndExpired = provider({
      instanceId: ProviderInstanceId.make("acpRegistry_devin"),
      driver: ProviderDriverKind.make("acpRegistry"),
      usageProviderKind: "devin",
      usageLimits: {
        checkedAt: "2026-09-03T11:58:00.000Z",
        windows: [
          dailyWindow,
          {
            id: DEVIN_RATE_LIMIT_WINDOW_ID,
            kind: "session",
            label: "Rate limit",
            usedPercent: 25,
            resetsAt: "2026-09-03T12:45:00.000Z",
          },
        ],
      },
    });
    const devinExpired = provider({
      instanceId: ProviderInstanceId.make("acpRegistry_devin_expired"),
      driver: ProviderDriverKind.make("acpRegistry"),
      usageProviderKind: "devin",
      usageLimits: {
        checkedAt: "2026-09-03T11:58:00.000Z",
        windows: [
          dailyWindow,
          {
            id: DEVIN_RATE_LIMIT_WINDOW_ID,
            kind: "session",
            label: "Rate limit",
            usedPercent: 100,
            resetsAt: "2026-09-03T11:30:00.000Z",
          },
        ],
      },
    });
    for (const devin of [devinWithIdleAndExpired, devinExpired]) {
      const presentations = new Map([
        [
          EnvironmentId.make("env-a"),
          { entry: { target: { label: "Local" } }, serverConfig: { providers: [devin] } },
        ],
      ]);
      const accounts = collectLimitAccounts(presentations, now);
      expect(accounts[0]?.limits.windows.map((w) => w.id)).toEqual(["devin-daily"]);
      expect(collectLimitPools(accounts, now)[0]?.windows.map((w) => w.id)).toEqual([
        "devin-daily",
      ]);
      expect(
        collectProviderUsageLimits(
          devin.instanceId,
          [devin],
          [],
          now,
        )?.accounts[0]?.limits.windows.map((w) => w.id),
      ).toEqual(["devin-daily"]);
    }
  });

  it("keeps anonymous Devin and generic ACP distinct on a shared remote hub while preserving same-kind dedup, local isolation and workspaces", () => {
    const devinAnon = {
      id: "login.json",
      driver: ProviderDriverKind.make("acpRegistry"),
      usageProviderKind: "devin" as const,
      usageLimits: {
        checkedAt: "2026-09-03T11:55:00.000Z",
        windows: [{ ...dailyWindow, usedPercent: 30 }],
      },
    };
    const genericAnon = {
      id: "login.json",
      driver: ProviderDriverKind.make("acpRegistry"),
      usageProviderKind: "acpRegistry" as const,
      usageLimits: {
        checkedAt: "2026-09-03T11:56:00.000Z",
        windows: [{ ...window, id: "acp-session", usedPercent: 60 }],
      },
    };
    const devinInstance = provider({
      instanceId: ProviderInstanceId.make("acpRegistry_devin"),
      driver: ProviderDriverKind.make("acpRegistry"),
      usageProviderKind: "devin",
    });
    const genericInstance = provider({
      instanceId: ProviderInstanceId.make("acpRegistry_generic"),
      driver: ProviderDriverKind.make("acpRegistry"),
      usageProviderKind: "acpRegistry",
    });

    for (const pair of [
      [devinAnon, genericAnon],
      [genericAnon, devinAnon],
    ]) {
      const remoteSources = decodeUsageLimitSources([
        {
          id: UsageLimitSourceId.make("shared-hub"),
          kind: "cliproxy" as const,
          label: "Shared Hub",
          origin: "https://hub.example",
          endpoint: "https://hub.example",
          checkedAt: "2026-09-03T11:56:00.000Z",
          accounts: pair,
        },
      ]);
      const presentations = new Map([
        [
          EnvironmentId.make("env-a"),
          {
            entry: { target: { label: "Laptop" } },
            serverConfig: {
              providers: [devinInstance, genericInstance],
              usageLimitSources: remoteSources,
            },
          },
        ],
      ]);

      const accounts = collectLimitAccounts(presentations, now);
      expect(accounts).toHaveLength(2);
      expect(new Set(accounts.map((a) => a.key)).size).toBe(2);
      expect(accounts.find((a) => a.usageProviderKind === "devin")?.key).toBe(
        "devin:https://hub.example:login.json",
      );
      expect(accounts.find((a) => a.usageProviderKind === "acpRegistry")?.key).toBe(
        "https://hub.example:login.json",
      );

      const pools = collectLimitPools(accounts, now);
      expect(pools).toHaveLength(2);
      expect(pools.map((p) => p.usageProviderKind).sort()).toEqual(["acpRegistry", "devin"]);
      expect(pools.find((p) => p.usageProviderKind === "devin")?.accounts).toHaveLength(1);
      expect(pools.find((p) => p.usageProviderKind === "acpRegistry")?.accounts).toHaveLength(1);

      const devinReport = collectProviderUsageLimits(
        devinInstance.instanceId,
        [devinInstance, genericInstance],
        remoteSources,
        now,
      );
      expect(devinReport?.accounts).toHaveLength(1);
      expect(devinReport?.accounts[0]).toMatchObject({
        id: "shared-hub:login.json",
        usageProviderKind: "devin",
      });

      const genericReport = collectProviderUsageLimits(
        genericInstance.instanceId,
        [devinInstance, genericInstance],
        remoteSources,
        now,
      );
      expect(genericReport?.accounts).toHaveLength(1);
      expect(genericReport?.accounts[0]).toMatchObject({
        id: "shared-hub:login.json",
        usageProviderKind: "acpRegistry",
      });
    }

    // Same-kind remote duplicates still merge across environments, while local hubs stay isolated and workspaces stay distinct.
    const devinFresher = {
      ...devinAnon,
      usageLimits: {
        checkedAt: "2026-09-03T11:59:00.000Z",
        windows: [{ ...dailyWindow, usedPercent: 45 }],
      },
    };
    for (const [first, second] of [
      [devinAnon, devinFresher],
      [devinFresher, devinAnon],
    ] as const) {
      const remoteDedup = new Map([
        [
          EnvironmentId.make("env-a"),
          {
            entry: { target: { label: "Laptop" } },
            serverConfig: {
              providers: [],
              usageLimitSources: decodeUsageLimitSources([
                {
                  id: UsageLimitSourceId.make("hub-a"),
                  kind: "cliproxy" as const,
                  label: "Hub A",
                  origin: "https://hub.example",
                  endpoint: "https://hub.example",
                  checkedAt: "2026-09-03T11:55:00.000Z",
                  accounts: [first],
                },
              ]),
            },
          },
        ],
        [
          EnvironmentId.make("env-b"),
          {
            entry: { target: { label: "Desktop" } },
            serverConfig: {
              providers: [],
              usageLimitSources: decodeUsageLimitSources([
                {
                  id: UsageLimitSourceId.make("hub-b"),
                  kind: "cliproxy" as const,
                  label: "Hub B",
                  origin: "https://hub.example",
                  endpoint: "https://hub.example",
                  checkedAt: "2026-09-03T11:59:00.000Z",
                  accounts: [second],
                },
              ]),
            },
          },
        ],
      ]);
      const deduped = collectLimitAccounts(remoteDedup, now);
      expect(deduped).toHaveLength(1);
      expect(deduped[0]?.key).toBe("devin:https://hub.example:login.json");
      expect(deduped[0]?.limits.windows[0]?.usedPercent).toBe(45);
      expect(collectLimitPools(deduped, now)[0]?.accounts).toHaveLength(1);

      const sameEnvRemoteSources = decodeUsageLimitSources([
        {
          id: UsageLimitSourceId.make("hub-a"),
          kind: "cliproxy" as const,
          label: "Hub A",
          origin: "https://hub.example",
          endpoint: "https://hub.example",
          checkedAt: "2026-09-03T11:55:00.000Z",
          accounts: [first],
        },
        {
          id: UsageLimitSourceId.make("hub-b"),
          kind: "cliproxy" as const,
          label: "Hub B",
          origin: "https://hub.example",
          endpoint: "https://hub.example",
          checkedAt: "2026-09-03T11:59:00.000Z",
          accounts: [second],
        },
      ]);
      const dedupReport = collectProviderUsageLimits(
        devinInstance.instanceId,
        [devinInstance],
        sameEnvRemoteSources,
        now,
      );
      expect(dedupReport?.accounts).toHaveLength(1);
      expect(dedupReport?.accounts[0]?.limits.windows[0]?.usedPercent).toBe(45);
    }

    const localIsolation = new Map([
      [
        EnvironmentId.make("env-a"),
        {
          entry: { target: { label: "Laptop" } },
          serverConfig: {
            providers: [],
            usageLimitSources: decodeUsageLimitSources([
              {
                id: UsageLimitSourceId.make("hub"),
                kind: "cliproxy" as const,
                label: "Local Hub",
                origin: "http://localhost:8317",
                endpoint: "http://localhost:8317",
                checkedAt: "2026-09-03T11:55:00.000Z",
                accounts: [devinAnon],
              },
            ]),
          },
        },
      ],
      [
        EnvironmentId.make("env-b"),
        {
          entry: { target: { label: "Desktop" } },
          serverConfig: {
            providers: [],
            usageLimitSources: decodeUsageLimitSources([
              {
                id: UsageLimitSourceId.make("hub"),
                kind: "cliproxy" as const,
                label: "Local Hub",
                origin: "http://localhost:8317",
                endpoint: "http://localhost:8317",
                checkedAt: "2026-09-03T11:59:00.000Z",
                accounts: [devinFresher],
              },
            ]),
          },
        },
      ],
    ]);
    expect(collectLimitAccounts(localIsolation, now).map((a) => a.key)).toEqual([
      "devin:env-a:hub:login.json",
      "devin:env-b:hub:login.json",
    ]);

    // Anonymous remote hub pruned-only sibling collapses beside readable sibling in both orders.
    const devinAnonExpired = {
      ...devinAnon,
      usageLimits: {
        checkedAt: "2026-09-03T11:54:00.000Z",
        windows: [
          {
            id: DEVIN_RATE_LIMIT_WINDOW_ID,
            kind: "session" as const,
            label: "Rate limit",
            usedPercent: 100,
            resetsAt: "2026-09-03T11:30:00.000Z",
          },
        ],
      },
    };
    for (const [first, second] of [
      [devinAnon, devinAnonExpired],
      [devinAnonExpired, devinAnon],
    ] as const) {
      const pairedRemote = decodeUsageLimitSources([
        {
          id: UsageLimitSourceId.make("hub-a"),
          kind: "cliproxy" as const,
          label: "Hub A",
          origin: "https://hub.example",
          endpoint: "https://hub.example",
          checkedAt: "2026-09-03T11:55:00.000Z",
          accounts: [first],
        },
        {
          id: UsageLimitSourceId.make("hub-b"),
          kind: "cliproxy" as const,
          label: "Hub B",
          origin: "https://hub.example",
          endpoint: "https://hub.example",
          checkedAt: "2026-09-03T11:55:00.000Z",
          accounts: [second],
        },
      ]);
      const anonReport = collectProviderUsageLimits(
        devinInstance.instanceId,
        [devinInstance],
        pairedRemote,
        now,
      );
      expect(anonReport?.accounts).toHaveLength(1);
      expect(anonReport?.accounts[0]?.limits.windows.map((w) => w.id)).toEqual(["devin-daily"]);
    }

    const distinctWorkspaces = decodeUsageLimitSources([
      {
        id: UsageLimitSourceId.make("shared-hub"),
        kind: "cliproxy" as const,
        label: "Shared Hub",
        origin: "https://hub.example",
        endpoint: "https://hub.example",
        checkedAt: "2026-09-03T11:55:00.000Z",
        accounts: [
          {
            ...devinAnon,
            workspaceId: "ws-1",
            usageLimits: {
              ...devinAnon.usageLimits,
              resetCredits: { availableCount: 2, nextCreditId: "ws-1-credit" },
            },
          },
          {
            ...devinAnon,
            workspaceId: "ws-2",
            usageLimits: {
              ...devinAnon.usageLimits,
              resetCredits: { availableCount: 3, nextCreditId: "ws-2-credit" },
            },
          },
        ],
      },
    ]);
    const workspaceAccounts = collectLimitAccounts(
      new Map([
        [
          EnvironmentId.make("env-a"),
          {
            entry: { target: { label: "Laptop" } },
            serverConfig: { providers: [devinInstance], usageLimitSources: distinctWorkspaces },
          },
        ],
      ]),
      now,
    );
    expect(workspaceAccounts.map((a) => a.key)).toEqual([
      "devin:https://hub.example:login.json:ws-1",
      "devin:https://hub.example:login.json:ws-2",
    ]);
    const workspaceReport = collectProviderUsageLimits(
      devinInstance.instanceId,
      [devinInstance],
      distinctWorkspaces,
      now,
    );
    expect(workspaceReport?.accounts.map((a) => a.id)).toEqual([
      "shared-hub:login.json:ws-1",
      "shared-hub:login.json:ws-2",
    ]);
    expect(workspaceReport?.accounts.map((a) => a.resetCreditInput)).toEqual([
      { sourceId: "shared-hub", accountId: "login.json", creditId: "ws-1-credit" },
      { sourceId: "shared-hub", accountId: "login.json", creditId: "ws-2-credit" },
    ]);

    // Unreadable/expired workspace rows sharing a hub and account filename also receive distinct report IDs.
    for (const workspaceLimits of [
      {
        checkedAt: "2026-09-03T11:55:00.000Z",
        windows: [
          {
            id: DEVIN_RATE_LIMIT_WINDOW_ID,
            kind: "session" as const,
            label: "Rate limit",
            usedPercent: 100,
            resetsAt: "2026-09-03T11:30:00.000Z",
          },
        ],
      },
      {
        checkedAt: "2026-09-03T11:55:00.000Z",
        windows: [],
        unavailable: { reason: "probeFailed" as const, message: "Workspace timeout" },
      },
    ]) {
      const unreadableWorkspaces = decodeUsageLimitSources([
        {
          id: UsageLimitSourceId.make("shared-hub"),
          kind: "cliproxy" as const,
          label: "Shared Hub",
          origin: "https://hub.example",
          endpoint: "https://hub.example",
          checkedAt: "2026-09-03T11:55:00.000Z",
          accounts: [
            { ...devinAnon, workspaceId: "ws-1", usageLimits: workspaceLimits },
            { ...devinAnon, workspaceId: "ws-2", usageLimits: workspaceLimits },
          ],
        },
      ]);
      const unreadableReport = collectProviderUsageLimits(
        devinInstance.instanceId,
        [devinInstance],
        unreadableWorkspaces,
        now,
      );
      expect(unreadableReport?.accounts.map((a) => a.id)).toEqual([
        "shared-hub:login.json:ws-1",
        "shared-hub:login.json:ws-2",
      ]);
    }

    // Embedded colons and literal %3A across environment, source, account and workspace never collide and preserve raw redemption inputs.
    const ambiguousPairs = [
      {
        label: "login+ws vs login:ws",
        first: {
          ...devinAnon,
          id: "login",
          workspaceId: "ws",
          usageLimits: {
            checkedAt: "2026-09-03T11:55:00.000Z",
            windows: [{ ...dailyWindow, usedPercent: 25 }],
            resetCredits: { availableCount: 2, nextCreditId: "c-first" },
          },
        },
        second: {
          ...devinAnon,
          id: "login:ws",
          usageLimits: {
            checkedAt: "2026-09-03T11:56:00.000Z",
            windows: [{ ...dailyWindow, usedPercent: 84 }],
            resetCredits: { availableCount: 3, nextCreditId: "c-second" },
          },
        },
      },
      {
        label: "login:personal+ws vs login+personal:ws",
        first: {
          ...devinAnon,
          id: "login:personal",
          workspaceId: "ws",
          usageLimits: {
            checkedAt: "2026-09-03T11:55:00.000Z",
            windows: [{ ...dailyWindow, usedPercent: 25 }],
            resetCredits: { availableCount: 2, nextCreditId: "c-first" },
          },
        },
        second: {
          ...devinAnon,
          id: "login",
          workspaceId: "personal:ws",
          usageLimits: {
            checkedAt: "2026-09-03T11:56:00.000Z",
            windows: [{ ...dailyWindow, usedPercent: 84 }],
            resetCredits: { availableCount: 3, nextCreditId: "c-second" },
          },
        },
      },
      {
        label: "literal %3A vs colon",
        first: {
          ...devinAnon,
          id: "login%3Aws",
          usageLimits: {
            checkedAt: "2026-09-03T11:55:00.000Z",
            windows: [{ ...dailyWindow, usedPercent: 25 }],
            resetCredits: { availableCount: 2, nextCreditId: "c-first" },
          },
        },
        second: {
          ...devinAnon,
          id: "login:ws",
          usageLimits: {
            checkedAt: "2026-09-03T11:56:00.000Z",
            windows: [{ ...dailyWindow, usedPercent: 84 }],
            resetCredits: { availableCount: 3, nextCreditId: "c-second" },
          },
        },
      },
    ];
    for (const { label, first, second } of ambiguousPairs) {
      const decodedPair = decodeUsageLimitSources([
        {
          id: UsageLimitSourceId.make("hub"),
          kind: "cliproxy" as const,
          label: "Hub",
          checkedAt: "2026-09-03T11:56:00.000Z",
          accounts: [first, second],
        },
      ]);
      const pairAccounts = collectLimitAccounts(
        new Map([
          [
            EnvironmentId.make("env-a"),
            {
              entry: { target: { label: "Local" } },
              serverConfig: { providers: [devinInstance], usageLimitSources: decodedPair },
            },
          ],
        ]),
        now,
      );
      expect(pairAccounts, label).toHaveLength(2);
      expect(new Set(pairAccounts.map((a) => a.key)).size, label).toBe(2);
      expect(pairAccounts.map((a) => a.redeem?.input)).toEqual([
        { sourceId: "hub", accountId: first.id, creditId: "c-first" },
        { sourceId: "hub", accountId: second.id, creditId: "c-second" },
      ]);

      const [pool] = collectLimitPools(pairAccounts, now);
      const dailyColumns = pool?.windows
        .find((w) => w.id === "devin-daily")
        ?.columns.map((c) => c.window?.usedPercent)
        .sort((a, b) => (a ?? 0) - (b ?? 0));
      expect(dailyColumns, label).toEqual([25, 84]);

      const pairReport = collectProviderUsageLimits(
        devinInstance.instanceId,
        [devinInstance],
        decodedPair,
        now,
      );
      expect(pairReport?.accounts, label).toHaveLength(2);
      expect(new Set(pairReport?.accounts.map((a) => a.id)).size, label).toBe(2);
      expect(pairReport?.accounts.map((a) => a.resetCreditInput)).toEqual([
        { sourceId: "hub", accountId: first.id, creditId: "c-first" },
        { sourceId: "hub", accountId: second.id, creditId: "c-second" },
      ]);
    }

    // Embedded colons across environmentId and source.id stay distinct without mangling raw redemption sourceId.
    const envSourceCollision = collectLimitAccounts(
      new Map([
        [
          EnvironmentId.make("env:a"),
          {
            entry: { target: { label: "Env A" } },
            serverConfig: {
              providers: [],
              usageLimitSources: decodeUsageLimitSources([
                {
                  id: UsageLimitSourceId.make("hub"),
                  kind: "cliproxy" as const,
                  label: "Hub 1",
                  checkedAt: "2026-09-03T11:55:00.000Z",
                  accounts: [
                    {
                      ...devinAnon,
                      id: "login",
                      usageLimits: {
                        checkedAt: "2026-09-03T11:55:00.000Z",
                        windows: [{ ...dailyWindow, usedPercent: 25 }],
                        resetCredits: { availableCount: 1, nextCreditId: "c1" },
                      },
                    },
                  ],
                },
              ]),
            },
          },
        ],
        [
          EnvironmentId.make("env"),
          {
            entry: { target: { label: "Env B" } },
            serverConfig: {
              providers: [],
              usageLimitSources: decodeUsageLimitSources([
                {
                  id: UsageLimitSourceId.make("a:hub"),
                  kind: "cliproxy" as const,
                  label: "Hub 2",
                  checkedAt: "2026-09-03T11:56:00.000Z",
                  accounts: [
                    {
                      ...devinAnon,
                      id: "login",
                      usageLimits: {
                        checkedAt: "2026-09-03T11:56:00.000Z",
                        windows: [{ ...dailyWindow, usedPercent: 84 }],
                        resetCredits: { availableCount: 1, nextCreditId: "c2" },
                      },
                    },
                  ],
                },
              ]),
            },
          },
        ],
      ]),
      now,
    );
    expect(envSourceCollision).toHaveLength(2);
    expect(new Set(envSourceCollision.map((a) => a.key)).size).toBe(2);
    expect(envSourceCollision.map((a) => a.redeem?.input)).toEqual([
      { sourceId: "hub", accountId: "login", creditId: "c1" },
      { sourceId: "a:hub", accountId: "login", creditId: "c2" },
    ]);
    const [envPool] = collectLimitPools(envSourceCollision, now);
    expect(
      envPool?.windows
        .find((w) => w.id === "devin-daily")
        ?.columns.map((c) => c.window?.usedPercent)
        .sort((a, b) => (a ?? 0) - (b ?? 0)),
    ).toEqual([25, 84]);
  });

  it("reconciles windowless explicit credit balances and equal-time ties across Codex, generic ACP, and Devin", () => {
    const now = Date.parse("2026-09-03T12:00:00.000Z");
    const envId = EnvironmentId.make("env-a");
    const permutations3 = <T>(items: readonly [T, T, T]): ReadonlyArray<readonly [T, T, T]> => [
      [items[0], items[1], items[2]],
      [items[0], items[2], items[1]],
      [items[1], items[0], items[2]],
      [items[1], items[2], items[0]],
      [items[2], items[0], items[1]],
      [items[2], items[1], items[0]],
    ];

    const providerSpecs = [
      {
        label: "codex",
        driver: ProviderDriverKind.make("codex"),
        instanceId: ProviderInstanceId.make("codex"),
        usageProviderKind: undefined,
        window: {
          id: "primary",
          kind: "session" as const,
          label: "5h",
          usedPercent: 30,
          resetsAt: "2026-09-03T15:00:00.000Z",
        },
      },
      {
        label: "generic-acp",
        driver: ProviderDriverKind.make("acpRegistry"),
        instanceId: ProviderInstanceId.make("acpRegistry_other"),
        usageProviderKind: "acpRegistry" as const,
        window: {
          id: "primary",
          kind: "session" as const,
          label: "5h",
          usedPercent: 30,
          resetsAt: "2026-09-03T15:00:00.000Z",
        },
      },
      {
        label: "devin",
        driver: ProviderDriverKind.make("acpRegistry"),
        instanceId: ProviderInstanceId.make("acpRegistry_devin"),
        usageProviderKind: "devin" as const,
        window: {
          id: "devin-daily",
          kind: "session" as const,
          label: "Daily",
          usedPercent: 30,
          resetsAt: "2026-09-04T00:00:00.000Z",
          windowDurationMins: 1440,
        },
      },
    ] as const;

    for (const spec of providerSpecs) {
      const makeSource = (
        id: string,
        accountId: string,
        checkedAt: string,
        windows: ReadonlyArray<typeof spec.window>,
        extra: {
          readonly resetCredits?: {
            readonly availableCount: number;
            readonly nextCreditId?: string;
          };
          readonly unavailable?: { readonly reason: "probeFailed"; readonly message: string };
          readonly workspaceId?: string;
        },
        skipDecode = false,
      ) => {
        const raw = [
          {
            id: UsageLimitSourceId.make(id),
            kind: "cliproxy" as const,
            label: id,
            checkedAt,
            accounts: [
              {
                id: accountId,
                driver: spec.driver,
                ...(spec.usageProviderKind ? { usageProviderKind: spec.usageProviderKind } : {}),
                email: "same@example.com",
                ...(extra.workspaceId ? { workspaceId: extra.workspaceId } : {}),
                usageLimits: {
                  checkedAt,
                  windows: [...windows],
                  ...(extra.resetCredits ? { resetCredits: extra.resetCredits } : {}),
                  ...(extra.unavailable ? { unavailable: extra.unavailable } : {}),
                },
              },
            ],
          },
        ];
        return (skipDecode ? raw : decodeUsageLimitSources(raw))[0]!;
      };

      const olderPositive = makeSource(
        "hub-old",
        "acct-old",
        "2026-09-03T11:30:00.000Z",
        [spec.window],
        { resetCredits: { availableCount: 1, nextCreditId: "old-hub-credit" } },
      );
      const omittedEmpty = makeSource(
        "hub-omitted",
        "acct-omitted",
        "2026-09-03T11:59:00.000Z",
        [],
        {},
      );
      const failedZero = makeSource("hub-failed", "acct-failed", "2026-09-03T11:59:00.000Z", [], {
        resetCredits: { availableCount: 0 },
        unavailable: { reason: "probeFailed", message: "Upstream 502" },
      });

      const readableNative = provider({
        driver: spec.driver,
        instanceId: spec.instanceId,
        ...(spec.usageProviderKind ? { usageProviderKind: spec.usageProviderKind } : {}),
        auth: { status: "authenticated", email: "same@example.com" },
        usageLimits: {
          checkedAt: "2026-09-03T11:40:00.000Z",
          windows: [spec.window],
          resetCredits: { availableCount: 2 },
        },
      });
      const sourceOnlyNative = provider({
        driver: spec.driver,
        instanceId: spec.instanceId,
        ...(spec.usageProviderKind ? { usageProviderKind: spec.usageProviderKind } : {}),
        auth: { status: "authenticated" },
      });
      const failedNative = provider({
        driver: spec.driver,
        instanceId: spec.instanceId,
        ...(spec.usageProviderKind ? { usageProviderKind: spec.usageProviderKind } : {}),
        auth: { status: "authenticated", email: "same@example.com" },
        usageLimits: {
          checkedAt: "2026-09-03T11:59:00.000Z",
          windows: [],
          unavailable: { reason: "probeFailed", message: "Native 503" },
        },
      });
      const windowlessCreditNative = provider({
        driver: spec.driver,
        instanceId: spec.instanceId,
        ...(spec.usageProviderKind ? { usageProviderKind: spec.usageProviderKind } : {}),
        auth: { status: "authenticated", email: "same@example.com" },
        usageLimits: {
          checkedAt: "2026-09-03T11:40:00.000Z",
          windows: [],
          resetCredits: { availableCount: 2 },
        },
      });
      const duplicateOmittedNative = provider({
        driver: spec.driver,
        instanceId: ProviderInstanceId.make(`${spec.instanceId}_dup`),
        ...(spec.usageProviderKind ? { usageProviderKind: spec.usageProviderKind } : {}),
        auth: { status: "authenticated", email: "same@example.com" },
        usageLimits: {
          checkedAt: "2026-09-03T11:45:00.000Z",
          windows: [],
        },
      });

      // A credit-only windowless source alone never creates a pool meter.
      const standaloneCreditOnly = makeSource(
        "hub-credit-only",
        "acct-credit-only",
        "2026-09-03T11:50:00.000Z",
        [],
        { resetCredits: { availableCount: 0 } },
      );
      expect(
        collectLimitAccounts(
          new Map([
            [
              envId,
              {
                entry: { target: { label: "Local" } },
                serverConfig: {
                  providers: [sourceOnlyNative],
                  usageLimitSources: [standaloneCreditOnly],
                },
              },
            ],
          ]),
          now,
        ),
        `${spec.label} credit-only must not create meter`,
      ).toHaveLength(0);

      // Newer windowless explicit balances invalidate older hub targets (zero, zero+id, missing id, whitespace id).
      const invalidatingCases = [
        { label: "zero", resetCredits: { availableCount: 0 }, skipDecode: false },
        {
          label: "zero-with-id",
          resetCredits: { availableCount: 0, nextCreditId: "zero-id" },
          skipDecode: false,
        },
        { label: "missing-id", resetCredits: { availableCount: 2 }, skipDecode: false },
        {
          label: "blank-id",
          resetCredits: { availableCount: 2, nextCreditId: "   " },
          skipDecode: true,
        },
      ] as const;

      for (const testCase of invalidatingCases) {
        const newerWindowless = makeSource(
          "hub-new",
          "acct-new",
          "2026-09-03T11:50:00.000Z",
          [],
          { resetCredits: testCase.resetCredits },
          testCase.skipDecode,
        );

        for (const orderedSources of permutations3([
          olderPositive,
          newerWindowless,
          omittedEmpty,
        ])) {
          // 1) Native-backed: invalidates older hub target and keeps native fallback.
          const nativePool = collectLimitAccounts(
            new Map([
              [
                envId,
                {
                  entry: { target: { label: "Local" } },
                  serverConfig: {
                    providers: [readableNative],
                    usageLimitSources: orderedSources,
                  },
                },
              ],
            ]),
            now,
          );
          expect(nativePool, `${spec.label} ${testCase.label} native pool`).toHaveLength(1);
          expect(nativePool[0]?.limits.resetCredits?.availableCount).toBe(
            testCase.resetCredits.availableCount,
          );
          expect(nativePool[0]?.redeem).toEqual({
            environmentId: envId,
            input: { instanceId: spec.instanceId },
          });

          const nativeReport = collectProviderUsageLimits(
            spec.instanceId,
            [readableNative],
            orderedSources,
            now,
          );
          expect(nativeReport?.accounts[0]?.limits.resetCredits?.availableCount).toBe(
            testCase.resetCredits.availableCount,
          );
          expect(nativeReport?.accounts[0]?.resetCreditInput).toEqual({
            instanceId: spec.instanceId,
          });

          // 2) Source-only and failed-native: invalidates older hub target with NO stale positive action on any row.
          for (const nonReadableNative of [sourceOnlyNative, failedNative]) {
            const sourcePool = collectLimitAccounts(
              new Map([
                [
                  envId,
                  {
                    entry: { target: { label: "Local" } },
                    serverConfig: {
                      providers: [nonReadableNative],
                      usageLimitSources: orderedSources,
                    },
                  },
                ],
              ]),
              now,
            );
            expect(sourcePool, `${spec.label} ${testCase.label} source pool`).toHaveLength(1);
            expect(sourcePool[0]?.limits.resetCredits?.availableCount).toBe(
              testCase.resetCredits.availableCount,
            );
            expect(sourcePool[0]?.redeem).toBeNull();

            const sourceReport = collectProviderUsageLimits(
              spec.instanceId,
              [nonReadableNative],
              orderedSources,
              now,
            );
            const oldRow = sourceReport?.accounts.find((a) => a.id === "hub-old:acct-old");
            expect(oldRow?.limits.resetCredits?.availableCount).toBe(
              testCase.resetCredits.availableCount,
            );
            expect(oldRow?.resetCreditInput).toBeUndefined();
          }
        }
      }

      // Controls: omitted or genuinely failed readings preserve the older positive hub target.
      for (const orderedSources of permutations3([olderPositive, omittedEmpty, failedZero])) {
        const controlPool = collectLimitAccounts(
          new Map([
            [
              envId,
              {
                entry: { target: { label: "Local" } },
                serverConfig: {
                  providers: [readableNative],
                  usageLimitSources: orderedSources,
                },
              },
            ],
          ]),
          now,
        );
        expect(controlPool[0]?.redeem).toEqual({
          environmentId: envId,
          input: {
            sourceId: "hub-old",
            accountId: "acct-old",
            creditId: "old-hub-credit",
          },
        });
        const controlReport = collectProviderUsageLimits(
          spec.instanceId,
          [sourceOnlyNative],
          orderedSources,
          now,
        );
        const oldRow = controlReport?.accounts.find((a) => a.id === "hub-old:acct-old");
        expect(oldRow?.resetCreditInput).toEqual({
          sourceId: "hub-old",
          accountId: "acct-old",
          creditId: "old-hub-credit",
        });
        expect(
          controlReport?.accounts.some((a) => a.limits.unavailable?.message === "Upstream 502"),
        ).toBe(true);
      }

      // Successful windowless native readings (including fresher duplicates omitting credits)
      // reconcile against newer hub balances without inventing a pool meter.
      const nativeVariants = [
        { label: "windowless-single", providers: [windowlessCreditNative] },
        {
          label: "windowless-dup-forward",
          providers: [windowlessCreditNative, duplicateOmittedNative],
        },
        {
          label: "windowless-dup-reverse",
          providers: [duplicateOmittedNative, windowlessCreditNative],
        },
      ] as const;

      const isDiagnosticEmptyRow = (rowId: string) =>
        rowId === "hub-omitted:acct-omitted" ||
        rowId === "hub-failed:acct-failed" ||
        (spec.label === "devin" && rowId === `${spec.instanceId}_dup`);

      for (const variant of nativeVariants) {
        // Windowless native + windowless hub never invents a pool meter.
        expect(
          collectLimitAccounts(
            new Map([
              [
                envId,
                {
                  entry: { target: { label: "Local" } },
                  serverConfig: {
                    providers: [...variant.providers],
                    usageLimitSources: [standaloneCreditOnly],
                  },
                },
              ],
            ]),
            now,
          ),
          `${spec.label} ${variant.label} windowless must not invent meter`,
        ).toHaveLength(0);

        for (const newerWindows of [[], [spec.window]] as const) {
          const windowLabel = newerWindows.length === 0 ? "windowless-hub" : "windowed-hub";

          // Invalidating newer hubs (zero, zero-with-id, missing-id, blank-id) update all eligible rows and fall back to native.
          for (const testCase of invalidatingCases) {
            const newerHub = makeSource(
              "hub-new",
              "acct-new",
              "2026-09-03T11:50:00.000Z",
              newerWindows,
              { resetCredits: testCase.resetCredits },
              testCase.skipDecode,
            );
            for (const orderedSources of permutations3([olderPositive, newerHub, omittedEmpty])) {
              const pool = collectLimitAccounts(
                new Map([
                  [
                    envId,
                    {
                      entry: { target: { label: "Local" } },
                      serverConfig: {
                        providers: [...variant.providers],
                        usageLimitSources: orderedSources,
                      },
                    },
                  ],
                ]),
                now,
              );
              expect(
                pool,
                `${spec.label} ${variant.label} ${windowLabel} ${testCase.label} pool`,
              ).toHaveLength(1);
              expect(pool[0]?.limits.resetCredits?.availableCount).toBe(
                testCase.resetCredits.availableCount,
              );
              expect(pool[0]?.redeem).toEqual({
                environmentId: envId,
                input: { instanceId: spec.instanceId },
              });

              const report = collectProviderUsageLimits(
                spec.instanceId,
                [...variant.providers],
                orderedSources,
                now,
              );
              const eligibleRows = (report?.accounts ?? []).filter(
                (a) => !isDiagnosticEmptyRow(a.id),
              );
              expect(
                eligibleRows.length,
                `${spec.label} ${variant.label} ${windowLabel} ${testCase.label} report rows`,
              ).toBeGreaterThan(0);
              for (const row of eligibleRows) {
                expect(
                  row.limits.resetCredits?.availableCount,
                  `${spec.label} ${variant.label} ${windowLabel} ${testCase.label} row ${row.id} balance`,
                ).toBe(testCase.resetCredits.availableCount);
                expect(
                  row.resetCreditInput,
                  `${spec.label} ${variant.label} ${windowLabel} ${testCase.label} row ${row.id} redeem`,
                ).toEqual({ instanceId: spec.instanceId });
              }
            }
          }

          // Positive newer hub with a valid ID updates all eligible rows and routes redemption to the hub.
          const newerPositiveHub = makeSource(
            "hub-new",
            "acct-new",
            "2026-09-03T11:50:00.000Z",
            newerWindows,
            { resetCredits: { availableCount: 3, nextCreditId: "new-hub-credit" } },
          );
          for (const orderedSources of permutations3([
            olderPositive,
            newerPositiveHub,
            omittedEmpty,
          ])) {
            const pool = collectLimitAccounts(
              new Map([
                [
                  envId,
                  {
                    entry: { target: { label: "Local" } },
                    serverConfig: {
                      providers: [...variant.providers],
                      usageLimitSources: orderedSources,
                    },
                  },
                ],
              ]),
              now,
            );
            expect(
              pool,
              `${spec.label} ${variant.label} ${windowLabel} positive pool`,
            ).toHaveLength(1);
            expect(pool[0]?.limits.resetCredits?.availableCount).toBe(3);
            expect(pool[0]?.redeem).toEqual({
              environmentId: envId,
              input: {
                sourceId: "hub-new",
                accountId: "acct-new",
                creditId: "new-hub-credit",
              },
            });

            const report = collectProviderUsageLimits(
              spec.instanceId,
              [...variant.providers],
              orderedSources,
              now,
            );
            const eligibleRows = (report?.accounts ?? []).filter(
              (a) => !isDiagnosticEmptyRow(a.id),
            );
            expect(eligibleRows.length).toBeGreaterThan(0);
            for (const row of eligibleRows) {
              expect(
                row.limits.resetCredits?.availableCount,
                `${spec.label} ${variant.label} ${windowLabel} positive row ${row.id} balance`,
              ).toBe(3);
              expect(
                row.resetCreditInput,
                `${spec.label} ${variant.label} ${windowLabel} positive row ${row.id} redeem`,
              ).toEqual({
                sourceId: "hub-new",
                accountId: "acct-new",
                creditId: "new-hub-credit",
              });
            }
          }
        }

        // Omitted or failed newer readings preserve the windowless native balance (2) and older positive hub route.
        for (const orderedSources of permutations3([olderPositive, omittedEmpty, failedZero])) {
          const controlPool = collectLimitAccounts(
            new Map([
              [
                envId,
                {
                  entry: { target: { label: "Local" } },
                  serverConfig: {
                    providers: [...variant.providers],
                    usageLimitSources: orderedSources,
                  },
                },
              ],
            ]),
            now,
          );
          expect(controlPool[0]?.limits.resetCredits?.availableCount).toBe(2);
          expect(controlPool[0]?.redeem).toEqual({
            environmentId: envId,
            input: {
              sourceId: "hub-old",
              accountId: "acct-old",
              creditId: "old-hub-credit",
            },
          });

          const controlReport = collectProviderUsageLimits(
            spec.instanceId,
            [...variant.providers],
            orderedSources,
            now,
          );
          const eligibleRows = (controlReport?.accounts ?? []).filter(
            (a) => !isDiagnosticEmptyRow(a.id),
          );
          expect(eligibleRows.length).toBeGreaterThan(0);
          for (const row of eligibleRows) {
            expect(row.limits.resetCredits?.availableCount).toBe(2);
            expect(row.resetCreditInput).toEqual({
              sourceId: "hub-old",
              accountId: "acct-old",
              creditId: "old-hub-credit",
            });
          }
          expect(
            controlReport?.accounts.some((a) => a.limits.unavailable?.message === "Upstream 502"),
          ).toBe(true);
        }
      }

      // Ambiguous workspaces isolate the windowless native credit balance from hub readings.
      const wsAHub = makeSource(
        "hub-ws-a",
        "acct-ws-a",
        "2026-09-03T11:50:00.000Z",
        [spec.window],
        {
          workspaceId: "ws-a",
          resetCredits: { availableCount: 0 },
        },
      );
      const wsBHub = makeSource(
        "hub-ws-b",
        "acct-ws-b",
        "2026-09-03T11:50:00.000Z",
        [spec.window],
        {
          workspaceId: "ws-b",
          resetCredits: { availableCount: 0 },
        },
      );
      const ambiguousReport = collectProviderUsageLimits(
        spec.instanceId,
        [windowlessCreditNative],
        [wsAHub, wsBHub],
        now,
      );
      const nativeAmbiguousRow = ambiguousReport?.accounts.find((a) => a.id === spec.instanceId);
      expect(
        nativeAmbiguousRow?.limits.resetCredits?.availableCount,
        `${spec.label} ambiguous workspace native stays isolated`,
      ).toBe(2);
      expect(nativeAmbiguousRow?.resetCreditInput).toEqual({ instanceId: spec.instanceId });

      // Equal-timestamp conflicting explicit hub balances resolve deterministically regardless of input order.
      const tieA = makeSource("hub-a", "acct-a", "2026-09-03T11:50:00.000Z", [spec.window], {
        resetCredits: { availableCount: 0 },
      });
      const tieB = makeSource("hub-b", "acct-b", "2026-09-03T11:50:00.000Z", [], {
        resetCredits: { availableCount: 3, nextCreditId: "tie-b-credit" },
      });
      const forwardPool = collectLimitAccounts(
        new Map([
          [
            envId,
            {
              entry: { target: { label: "Local" } },
              serverConfig: { providers: [sourceOnlyNative], usageLimitSources: [tieA, tieB] },
            },
          ],
        ]),
        now,
      );
      const reversePool = collectLimitAccounts(
        new Map([
          [
            envId,
            {
              entry: { target: { label: "Local" } },
              serverConfig: { providers: [sourceOnlyNative], usageLimitSources: [tieB, tieA] },
            },
          ],
        ]),
        now,
      );
      expect(forwardPool[0]?.limits.resetCredits, `${spec.label} equal-time pool`).toEqual(
        reversePool[0]?.limits.resetCredits,
      );
      expect(forwardPool[0]?.redeem, `${spec.label} equal-time pool redeem`).toEqual(
        reversePool[0]?.redeem,
      );

      const forwardReport = collectProviderUsageLimits(
        spec.instanceId,
        [readableNative],
        [tieA, tieB],
        now,
      );
      const reverseReport = collectProviderUsageLimits(
        spec.instanceId,
        [readableNative],
        [tieB, tieA],
        now,
      );
      expect(
        forwardReport?.accounts[0]?.limits.resetCredits,
        `${spec.label} equal-time report`,
      ).toEqual(reverseReport?.accounts[0]?.limits.resetCredits);
      expect(
        forwardReport?.accounts[0]?.resetCreditInput,
        `${spec.label} equal-time report redeem`,
      ).toEqual(reverseReport?.accounts[0]?.resetCreditInput);

      // Devin visibility helper suppresses credit-only readings beside readable siblings while preserving originally empty and failed diagnostics.
      if (spec.label === "devin") {
        const creditOnlySibling = makeSource(
          "hub-credit-only-vis",
          "acct-credit-only-vis",
          "2026-09-03T11:50:00.000Z",
          [],
          { resetCredits: { availableCount: 0 } },
        );
        const vis = resolveDevinUsageLimitVisibility(
          new Map([
            [
              envId,
              {
                entry: { target: { label: "Local" } },
                serverConfig: {
                  providers: [sourceOnlyNative],
                  usageLimitSources: [olderPositive, creditOnlySibling, omittedEmpty, failedZero],
                },
              },
            ],
          ]),
          now,
        );
        expect(vis.sourceState(envId, creditOnlySibling, creditOnlySibling.accounts[0]!)).toEqual({
          state: "prunedEmpty",
          hasReadableSibling: true,
          suppressed: true,
        });
        expect(vis.sourceState(envId, omittedEmpty, omittedEmpty.accounts[0]!)).toEqual({
          state: "diagnostic",
          hasReadableSibling: true,
          suppressed: false,
        });
        expect(vis.sourceState(envId, failedZero, failedZero.accounts[0]!)).toEqual({
          state: "diagnostic",
          hasReadableSibling: true,
          suppressed: false,
        });
      }
    }
  });

  it("preserves native Devin ownership, presentation, and credit fallback through stop expiry without native credits", () => {
    const resetAt = "2026-09-03T12:20:00.000Z";
    const beforeExpiry = Date.parse("2026-09-03T12:00:00.000Z");
    const exactExpiry = Date.parse(resetAt);
    const afterExpiry = Date.parse("2026-09-03T12:25:00.000Z");
    const envId = EnvironmentId.make("env-a");

    const dailyWindow = {
      id: "devin-daily",
      kind: "session" as const,
      label: "Daily",
      usedPercent: 25,
      resetsAt: "2026-09-04T00:00:00.000Z",
      windowDurationMins: 1440,
    };
    const nativeWork = provider({
      instanceId: ProviderInstanceId.make("acpRegistry_devin_work"),
      driver: ProviderDriverKind.make("acpRegistry"),
      usageProviderKind: "devin",
      displayName: "Work",
      accentColor: "#1177cc",
      iconUrl: "https://example.com/work.png",
      auth: { status: "authenticated", email: "work@example.com", label: "Core" },
      usageLimits: {
        checkedAt: "2026-09-03T11:55:00.000Z",
        credentialFingerprint: "fp-work-expiry",
        windows: [
          {
            id: DEVIN_RATE_LIMIT_WINDOW_ID,
            kind: "session",
            label: "Rate limit",
            usedPercent: 100,
            resetsAt: resetAt,
            modelIds: ["claude-opus"],
          },
        ],
      },
    });
    const linkedSource = decodeUsageLimitSources([
      {
        id: UsageLimitSourceId.make("hub"),
        kind: "cliproxy" as const,
        label: "Accounts",
        checkedAt: "2026-09-03T11:58:00.000Z",
        accounts: [
          {
            id: "devin-plan.json",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin" as const,
            email: "work@example.com",
            usageLimits: {
              checkedAt: "2026-09-03T11:58:00.000Z",
              credentialFingerprint: "fp-work-expiry",
              windows: [dailyWindow],
              resetCredits: { availableCount: 3 },
            },
          },
        ],
      },
    ]);

    for (const [phase, evalAt] of [
      ["before", beforeExpiry],
      ["exact", exactExpiry],
      ["after", afterExpiry],
    ] as const) {
      const pooled = collectLimitAccounts(
        new Map([
          [
            envId,
            {
              entry: { target: { label: "Local" } },
              serverConfig: { providers: [nativeWork], usageLimitSources: linkedSource },
            },
          ],
        ]),
        evalAt,
      );
      expect(pooled, `pool ${phase}`).toHaveLength(1);
      expect(pooled[0], `pool ${phase}`).toMatchObject({
        key: "env-a:acpRegistry_devin_work",
        displayName: "Work",
        accentColor: "#1177cc",
        iconUrl: "https://example.com/work.png",
        email: "work@example.com",
        plan: "Core",
        environments: [{ environmentId: envId, label: "Local" }],
        sourceLabel: null,
        redeem: {
          environmentId: envId,
          input: { instanceId: nativeWork.instanceId },
        },
      });
      expect(pooled[0]?.limits.resetCredits?.availableCount).toBe(3);
      expect(pooled[0]?.limits.windows.map((w) => w.id)).toEqual(
        phase === "before" ? ["devin-daily", DEVIN_RATE_LIMIT_WINDOW_ID] : ["devin-daily"],
      );

      const chat = collectProviderUsageLimits(
        nativeWork.instanceId,
        [nativeWork],
        linkedSource,
        evalAt,
      );
      expect(chat?.accounts, `chat ${phase}`).toHaveLength(1);
      expect(chat?.accounts[0], `chat ${phase}`).toMatchObject({
        id: phase === "before" ? "acpRegistry_devin_work" : "hub:devin-plan.json",
        ...(phase === "before" ? {} : { sourceLabel: "CLI Proxy" }),
        displayName: "Work",
        accentColor: "#1177cc",
        email: "work@example.com",
        plan: "Core",
        resetCreditInput: { instanceId: nativeWork.instanceId },
      });
      expect(chat?.accounts[0]?.limits.resetCredits?.availableCount).toBe(3);
      expect(chat?.accounts[0]?.limits.windows.map((w) => w.id)).toEqual(
        phase === "before" ? ["devin-daily", DEVIN_RATE_LIMIT_WINDOW_ID] : ["devin-daily"],
      );
    }

    // Failed native must NOT become the fallback owner when only a linked source is readable.
    const failedNative = provider({
      ...nativeWork,
      instanceId: ProviderInstanceId.make("acpRegistry_devin_failed"),
      displayName: "Broken Work",
      usageLimits: {
        checkedAt: "2026-09-03T11:59:00.000Z",
        credentialFingerprint: "fp-work-expiry",
        windows: [],
        unavailable: { reason: "probeFailed", message: "Auth expired" },
      },
    });
    const failedPool = collectLimitAccounts(
      new Map([
        [
          envId,
          {
            entry: { target: { label: "Local" } },
            serverConfig: { providers: [failedNative], usageLimitSources: linkedSource },
          },
        ],
      ]),
      afterExpiry,
    );
    expect(failedPool).toHaveLength(1);
    expect(failedPool[0]?.key).toBe("devin:env-a:hub:devin-plan.json");
    expect(failedPool[0]?.displayName).toBeNull();
    expect(failedPool[0]?.redeem).toBeNull();
    expect(failedPool[0]?.environments).toEqual([]);
  });

  it("disambiguates remote endpoint paths, percent escapes, and port-like account boundaries across pools and visibility", () => {
    const now = Date.parse("2026-09-03T12:00:00.000Z");
    const envId = EnvironmentId.make("env-a");
    const dailyWindow = {
      id: "devin-daily",
      kind: "session" as const,
      label: "Daily",
      usedPercent: 25,
      resetsAt: "2026-09-04T00:00:00.000Z",
      windowDurationMins: 1440,
    };

    const collisionPairs = [
      {
        label: "path colon vs account+workspace",
        first: {
          endpoint: "https://hub.example/base",
          accountId: "login.json",
          workspaceId: "ws",
        },
        second: {
          endpoint: "https://hub.example/base:login.json",
          accountId: "ws",
          workspaceId: undefined,
        },
      },
      {
        label: "path colon vs literal %3A",
        first: {
          endpoint: "https://hub.example/base:login.json",
          accountId: "ws",
          workspaceId: undefined,
        },
        second: {
          endpoint: "https://hub.example/base%3Alogin.json",
          accountId: "ws",
          workspaceId: undefined,
        },
      },
      {
        label: "numeric account+workspace vs port on hostname",
        first: {
          endpoint: "https://hub.example",
          accountId: "8443",
          workspaceId: "ws",
        },
        second: {
          endpoint: "https://hub.example:8443",
          accountId: "ws",
          workspaceId: undefined,
        },
      },
      {
        label: "numeric account+workspace vs port on IPv6",
        first: {
          endpoint: "http://[2001:db8::1]",
          accountId: "8443",
          workspaceId: "ws",
        },
        second: {
          endpoint: "http://[2001:db8::1]:8443",
          accountId: "ws",
          workspaceId: undefined,
        },
      },
      {
        label: "numeric/path account+workspace vs port+path on hostname",
        first: {
          endpoint: "https://hub.example",
          accountId: "8443/base",
          workspaceId: "login",
        },
        second: {
          endpoint: "https://hub.example:8443/base",
          accountId: "login",
          workspaceId: undefined,
        },
      },
      {
        label: "numeric/path account+workspace vs port+path on IPv6",
        first: {
          endpoint: "http://[2001:db8::1]",
          accountId: "8443/base",
          workspaceId: "login",
        },
        second: {
          endpoint: "http://[2001:db8::1]:8443/base",
          accountId: "login",
          workspaceId: undefined,
        },
      },
    ] as const;

    for (const pair of collisionPairs) {
      for (const mode of ["devin", "codex"] as const) {
        const driver = ProviderDriverKind.make(mode === "devin" ? "acpRegistry" : "codex");
        const baseWindow =
          mode === "devin"
            ? dailyWindow
            : {
                id: "primary",
                kind: "session" as const,
                label: "5h",
                usedPercent: 25,
                resetsAt: "2026-09-03T15:00:00.000Z",
              };
        const sources = decodeUsageLimitSources([
          {
            id: UsageLimitSourceId.make("hub-1"),
            kind: "cliproxy" as const,
            label: "Hub 1",
            origin: new URL(pair.first.endpoint).origin,
            endpoint: pair.first.endpoint,
            checkedAt: "2026-09-03T11:55:00.000Z",
            accounts: [
              {
                id: pair.first.accountId,
                ...(pair.first.workspaceId ? { workspaceId: pair.first.workspaceId } : {}),
                driver,
                ...(mode === "devin" ? { usageProviderKind: "devin" as const } : {}),
                usageLimits: {
                  checkedAt: "2026-09-03T11:55:00.000Z",
                  windows: [{ ...baseWindow, usedPercent: 25 }],
                  resetCredits: { availableCount: 1, nextCreditId: "c-first" },
                },
              },
            ],
          },
          {
            id: UsageLimitSourceId.make("hub-2"),
            kind: "cliproxy" as const,
            label: "Hub 2",
            origin: new URL(pair.second.endpoint).origin,
            endpoint: pair.second.endpoint,
            checkedAt: "2026-09-03T11:56:00.000Z",
            accounts: [
              {
                id: pair.second.accountId,
                ...(pair.second.workspaceId ? { workspaceId: pair.second.workspaceId } : {}),
                driver,
                ...(mode === "devin" ? { usageProviderKind: "devin" as const } : {}),
                usageLimits: {
                  checkedAt: "2026-09-03T11:56:00.000Z",
                  windows: [{ ...baseWindow, usedPercent: 84 }],
                  resetCredits: { availableCount: 1, nextCreditId: "c-second" },
                },
              },
            ],
          },
        ]);

        const accounts = collectLimitAccounts(
          new Map([
            [
              envId,
              {
                entry: { target: { label: "Local" } },
                serverConfig: { providers: [], usageLimitSources: sources },
              },
            ],
          ]),
          now,
        );
        expect(accounts, `${mode} ${pair.label}`).toHaveLength(2);
        expect(new Set(accounts.map((a) => a.key)).size, `${mode} ${pair.label} unique keys`).toBe(
          2,
        );
        expect(
          accounts.map((a) => a.redeem?.input),
          `${mode} ${pair.label} raw redemption tuples`,
        ).toEqual([
          { sourceId: "hub-1", accountId: pair.first.accountId, creditId: "c-first" },
          { sourceId: "hub-2", accountId: pair.second.accountId, creditId: "c-second" },
        ]);

        const [pool] = collectLimitPools(accounts, now);
        const columns = pool?.windows[0]?.columns
          .map((c) => c.window?.usedPercent)
          .sort((a, b) => (a ?? 0) - (b ?? 0));
        expect(columns, `${mode} ${pair.label} meter columns`).toEqual([25, 84]);
      }
    }

    // Ordinary remote public keys stay unchanged.
    const ordinarySources = decodeUsageLimitSources([
      {
        id: UsageLimitSourceId.make("hub-ord"),
        kind: "cliproxy" as const,
        label: "Hub Ord",
        origin: "https://hub.example",
        endpoint: "https://hub.example/base",
        checkedAt: "2026-09-03T11:55:00.000Z",
        accounts: [
          {
            id: "login.json",
            workspaceId: "ws",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin" as const,
            usageLimits: {
              checkedAt: "2026-09-03T11:55:00.000Z",
              windows: [dailyWindow],
            },
          },
        ],
      },
      {
        id: UsageLimitSourceId.make("hub-v6"),
        kind: "cliproxy" as const,
        label: "Hub V6",
        origin: "http://[2001:db8::1]:8443",
        endpoint: "http://[2001:db8::1]:8443",
        checkedAt: "2026-09-03T11:55:00.000Z",
        accounts: [
          {
            id: "login.json",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin" as const,
            usageLimits: {
              checkedAt: "2026-09-03T11:55:00.000Z",
              windows: [dailyWindow],
            },
          },
        ],
      },
    ]);
    const ordinaryAccounts = collectLimitAccounts(
      new Map([
        [
          envId,
          {
            entry: { target: { label: "Local" } },
            serverConfig: { providers: [], usageLimitSources: ordinarySources },
          },
        ],
      ]),
      now,
    );
    expect(ordinaryAccounts.map((a) => a.key)).toEqual([
      "devin:https://hub.example/base:login.json:ws",
      "devin:http://[2001:db8::1]:8443:login.json",
    ]);
  });

  it("preserves windowless native credit evidence and eligible routing when a fresher duplicate diagnostic wins", () => {
    const now = Date.parse("2026-09-03T12:00:00.000Z");
    const envId = EnvironmentId.make("env-a");
    const permutations = <T>(items: readonly T[]): ReadonlyArray<readonly T[]> => {
      if (items.length <= 1) return [items];
      const result: Array<readonly T[]> = [];
      for (let i = 0; i < items.length; i++) {
        const rest = [...items.slice(0, i), ...items.slice(i + 1)];
        for (const tail of permutations(rest)) {
          result.push([items[i]!, ...tail]);
        }
      }
      return result;
    };

    const providerSpecs = [
      {
        label: "codex",
        driver: ProviderDriverKind.make("codex"),
        instanceId: ProviderInstanceId.make("codex_ok"),
        failedId: ProviderInstanceId.make("codex_diag"),
        omittedId: ProviderInstanceId.make("codex_empty"),
        usageProviderKind: undefined,
        window: {
          id: "primary",
          kind: "session" as const,
          label: "5h",
          usedPercent: 30,
          resetsAt: "2026-09-03T15:00:00.000Z",
        },
      },
      {
        label: "generic-acp",
        driver: ProviderDriverKind.make("acpRegistry"),
        instanceId: ProviderInstanceId.make("acpRegistry_other_ok"),
        failedId: ProviderInstanceId.make("acpRegistry_other_diag"),
        omittedId: ProviderInstanceId.make("acpRegistry_other_empty"),
        usageProviderKind: "acpRegistry" as const,
        window: {
          id: "primary",
          kind: "session" as const,
          label: "5h",
          usedPercent: 30,
          resetsAt: "2026-09-03T15:00:00.000Z",
        },
      },
    ] as const;

    for (const spec of providerSpecs) {
      const makeSource = (
        id: string,
        accountId: string,
        checkedAt: string,
        windows: ReadonlyArray<typeof spec.window>,
        extra: {
          readonly resetCredits?: {
            readonly availableCount: number;
            readonly nextCreditId?: string;
          };
          readonly unavailable?: { readonly reason: "probeFailed"; readonly message: string };
        },
      ) =>
        decodeUsageLimitSources([
          {
            id: UsageLimitSourceId.make(id),
            kind: "cliproxy" as const,
            label: id,
            checkedAt,
            accounts: [
              {
                id: accountId,
                driver: spec.driver,
                ...(spec.usageProviderKind ? { usageProviderKind: spec.usageProviderKind } : {}),
                email: "same@example.com",
                usageLimits: {
                  checkedAt,
                  windows: [...windows],
                  ...(extra.resetCredits ? { resetCredits: extra.resetCredits } : {}),
                  ...(extra.unavailable ? { unavailable: extra.unavailable } : {}),
                },
              },
            ],
          },
        ])[0]!;

      const omittedHub = makeSource(
        "hub-omitted",
        "acct-omitted",
        "2026-09-03T11:58:00.000Z",
        [],
        {},
      );
      const failedHub = makeSource("hub-failed", "acct-failed", "2026-09-03T11:58:00.000Z", [], {
        resetCredits: { availableCount: 0 },
        unavailable: { reason: "probeFailed", message: "Hub 502" },
      });
      const olderPositiveHub = makeSource(
        "hub-old",
        "acct-old",
        "2026-09-03T11:30:00.000Z",
        [spec.window],
        { resetCredits: { availableCount: 1, nextCreditId: "old-hub-credit" } },
      );
      const newerZeroHub = makeSource("hub-zero", "acct-zero", "2026-09-03T11:50:00.000Z", [], {
        resetCredits: { availableCount: 0 },
      });
      const newerMissingIdHub = makeSource(
        "hub-noid",
        "acct-noid",
        "2026-09-03T11:50:00.000Z",
        [],
        { resetCredits: { availableCount: 4 } },
      );
      const newerPositiveHub = makeSource("hub-pos", "acct-pos", "2026-09-03T11:50:00.000Z", [], {
        resetCredits: { availableCount: 3, nextCreditId: "new-hub-credit" },
      });

      for (const unavailable of [
        { reason: "probeFailed" as const, message: "Native 503" },
        { reason: "unsupported" as const, message: "No sub limits" },
      ]) {
        const failedDuplicate = provider({
          driver: spec.driver,
          instanceId: spec.failedId,
          ...(spec.usageProviderKind ? { usageProviderKind: spec.usageProviderKind } : {}),
          auth: { status: "authenticated", email: "same@example.com" },
          usageLimits: {
            checkedAt: "2026-09-03T11:59:00.000Z",
            windows: [],
            unavailable,
          },
        });
        const omittedDuplicate = provider({
          driver: spec.driver,
          instanceId: spec.omittedId,
          ...(spec.usageProviderKind ? { usageProviderKind: spec.usageProviderKind } : {}),
          auth: { status: "authenticated", email: "same@example.com" },
          usageLimits: {
            checkedAt: "2026-09-03T11:45:00.000Z",
            windows: [],
          },
        });

        for (const nativeBalance of [2, 0] as const) {
          const successfulNative = provider({
            driver: spec.driver,
            instanceId: spec.instanceId,
            ...(spec.usageProviderKind ? { usageProviderKind: spec.usageProviderKind } : {}),
            auth: { status: "authenticated", email: "same@example.com" },
            usageLimits: {
              checkedAt: "2026-09-03T11:40:00.000Z",
              windows: [],
              resetCredits: { availableCount: nativeBalance },
            },
          });

          const nativeSets = [
            ...permutations([successfulNative, failedDuplicate]),
            ...permutations([successfulNative, omittedDuplicate, failedDuplicate]),
          ];
          const hubStates = [
            {
              label: "no-hub",
              sources: [] as const,
              expectedCount: nativeBalance,
              expectedInput: { instanceId: spec.instanceId },
              expectPoolMeters: 0,
            },
            {
              label: "omitted-hub",
              sources: [omittedHub] as const,
              expectedCount: nativeBalance,
              expectedInput: { instanceId: spec.instanceId },
              expectPoolMeters: 0,
            },
            {
              label: "failed-hub",
              sources: [failedHub] as const,
              expectedCount: nativeBalance,
              expectedInput: { instanceId: spec.instanceId },
              expectPoolMeters: 0,
            },
            {
              label: "older-positive-hub",
              sources: [olderPositiveHub] as const,
              expectedCount: nativeBalance,
              expectedInput:
                nativeBalance > 0
                  ? {
                      sourceId: UsageLimitSourceId.make("hub-old"),
                      accountId: "acct-old",
                      creditId: "old-hub-credit",
                    }
                  : { instanceId: spec.instanceId },
              expectPoolMeters: 1,
            },
            {
              label: "newer-zero-hub",
              sources: [olderPositiveHub, newerZeroHub] as const,
              expectedCount: 0,
              expectedInput: { instanceId: spec.instanceId },
              expectPoolMeters: 1,
            },
            {
              label: "newer-missing-id-hub",
              sources: [olderPositiveHub, newerMissingIdHub] as const,
              expectedCount: 4,
              expectedInput: { instanceId: spec.instanceId },
              expectPoolMeters: 1,
            },
            {
              label: "newer-positive-hub",
              sources: [olderPositiveHub, newerPositiveHub] as const,
              expectedCount: 3,
              expectedInput: {
                sourceId: UsageLimitSourceId.make("hub-pos"),
                accountId: "acct-pos",
                creditId: "new-hub-credit",
              },
              expectPoolMeters: 1,
            },
          ];

          for (const orderedNatives of nativeSets) {
            for (const hubState of hubStates) {
              const ctx = `${spec.label} ${unavailable.reason} bal=${nativeBalance} n=${orderedNatives.length} ${hubState.label}`;
              const pool = collectLimitAccounts(
                new Map([
                  [
                    envId,
                    {
                      entry: { target: { label: "Local" } },
                      serverConfig: {
                        providers: [...orderedNatives],
                        usageLimitSources: [...hubState.sources],
                      },
                    },
                  ],
                ]),
                now,
              );
              expect(pool, `${ctx} pool count`).toHaveLength(hubState.expectPoolMeters);
              if (hubState.expectPoolMeters === 1) {
                expect(pool[0]?.limits.resetCredits?.availableCount, `${ctx} pool credits`).toBe(
                  hubState.expectedCount,
                );
                expect(pool[0]?.redeem, `${ctx} pool redeem`).toEqual({
                  environmentId: envId,
                  input: hubState.expectedInput,
                });
              }

              const report = collectProviderUsageLimits(
                orderedNatives[0]!.instanceId,
                [...orderedNatives],
                [...hubState.sources],
                now,
              );
              const nativeRow = report?.accounts.find((a) => a.id === spec.failedId);
              expect(nativeRow, `${ctx} diagnostic winner row`).toBeDefined();
              expect(nativeRow?.limits.unavailable, `${ctx} retains diagnostic`).toEqual(
                unavailable,
              );
              expect(nativeRow?.limits.windows, `${ctx} no invented meters`).toEqual([]);
              expect(
                nativeRow?.limits.resetCredits?.availableCount,
                `${ctx} preserves credit balance`,
              ).toBe(hubState.expectedCount);
              expect(nativeRow?.resetCreditInput, `${ctx} routes via eligible owner`).toEqual(
                hubState.expectedInput,
              );
              const eligibleStandaloneRows = (report?.accounts ?? []).filter(
                (a) =>
                  a.id !== spec.failedId &&
                  a.id !== "hub-omitted:acct-omitted" &&
                  a.id !== "hub-failed:acct-failed",
              );
              for (const row of eligibleStandaloneRows) {
                expect(
                  row.limits.resetCredits?.availableCount,
                  `${ctx} standalone ${row.id} balance`,
                ).toBe(hubState.expectedCount);
                expect(row.resetCreditInput, `${ctx} standalone ${row.id} redeem`).toEqual(
                  hubState.expectedInput,
                );
              }
            }
          }
        }

        // Control: failed-only native remains ineligible and does not inherit hub credits or expose stale failed credits.
        const failedWithStaleCredits = provider({
          ...failedDuplicate,
          usageLimits: {
            ...failedDuplicate.usageLimits!,
            resetCredits: { availableCount: 9 },
          },
        });
        const failedOnlyReport = collectProviderUsageLimits(
          failedWithStaleCredits.instanceId,
          [failedWithStaleCredits],
          [newerPositiveHub],
          now,
        );
        const failedOnlyRow = failedOnlyReport?.accounts.find((a) => a.id === spec.failedId);
        expect(failedOnlyRow?.limits.unavailable).toEqual(unavailable);
        expect(failedOnlyRow?.limits.resetCredits).toBeUndefined();
      }
    }
  });

  it("excludes failed Devin native stops from redemption fallback for linked windowless credits", () => {
    const now = Date.parse("2026-09-03T12:00:00.000Z");
    const stopResetAt = "2026-09-03T12:20:00.000Z";
    const exactExpiry = Date.parse(stopResetAt);
    const afterExpiry = Date.parse("2026-09-03T12:25:00.000Z");
    const envId = EnvironmentId.make("env-a");

    const failedStopNative = provider({
      instanceId: ProviderInstanceId.make("acpRegistry_devin_diag_stop"),
      driver: ProviderDriverKind.make("acpRegistry"),
      usageProviderKind: "devin",
      displayName: "Devin Stop",
      auth: { status: "authenticated", email: "shared@example.com" },
      usageLimits: {
        checkedAt: "2026-09-03T11:59:00.000Z",
        credentialFingerprint: "fp-devin-stop",
        windows: [
          {
            id: "devin-daily",
            kind: "session",
            label: "Daily",
            usedPercent: 99,
            resetsAt: "2026-09-04T00:00:00.000Z",
            windowDurationMins: 1440,
          },
          {
            id: DEVIN_RATE_LIMIT_WINDOW_ID,
            kind: "session",
            label: "Rate limit",
            usedPercent: 100,
            resetsAt: stopResetAt,
            modelIds: ["claude-opus"],
          },
        ],
        unavailable: { reason: "probeFailed", message: "Upstream 503" },
      },
    });

    const successfulFallbackNative = provider({
      instanceId: ProviderInstanceId.make("acpRegistry_devin_ok_fallback"),
      driver: ProviderDriverKind.make("acpRegistry"),
      usageProviderKind: "devin",
      displayName: "Devin Healthy",
      auth: { status: "authenticated", email: "shared@example.com" },
      usageLimits: {
        checkedAt: "2026-09-03T11:50:00.000Z",
        credentialFingerprint: "fp-devin-stop",
        windows: [
          {
            id: DEVIN_RATE_LIMIT_WINDOW_ID,
            kind: "session",
            label: "Rate limit",
            usedPercent: 100,
            resetsAt: "2026-09-03T11:55:00.000Z",
            modelIds: ["claude-opus"],
          },
        ],
      },
    });

    const makeLinkedCreditsSource = (nextCreditId?: string) =>
      decodeUsageLimitSources([
        {
          id: UsageLimitSourceId.make("hub-devin-credits"),
          kind: "cliproxy" as const,
          label: "Accounts",
          checkedAt: "2026-09-03T11:58:00.000Z",
          accounts: [
            {
              id: "devin-credits.json",
              driver: ProviderDriverKind.make("acpRegistry"),
              usageProviderKind: "devin" as const,
              email: "shared@example.com",
              usageLimits: {
                checkedAt: "2026-09-03T11:58:00.000Z",
                credentialFingerprint: "fp-devin-stop",
                windows: [],
                resetCredits: {
                  availableCount: 3,
                  ...(nextCreditId !== undefined ? { nextCreditId } : {}),
                },
              },
            },
          ],
        },
      ]);

    const linkedNoId = makeLinkedCreditsSource();
    const linkedWithId = makeLinkedCreditsSource("hub-credit-3");

    // 1) Failed-only native + active stop + linked 3 credits without ID in both presentation orders: retain stop and credits, redeem is null.
    const envB = EnvironmentId.make("env-b");
    for (const presentations of [
      new Map([
        [
          envId,
          {
            entry: { target: { label: "Local" } },
            serverConfig: { providers: [failedStopNative], usageLimitSources: linkedNoId },
          },
        ],
      ]),
      new Map([
        [
          envId,
          {
            entry: { target: { label: "Local" } },
            serverConfig: { providers: [], usageLimitSources: linkedNoId },
          },
        ],
        [
          envB,
          {
            entry: { target: { label: "Remote" } },
            serverConfig: { providers: [failedStopNative] },
          },
        ],
      ]),
    ]) {
      const activePoolNoId = collectLimitAccounts(presentations, now);
      expect(activePoolNoId).toHaveLength(1);
      expect(activePoolNoId[0]?.limits.unavailable).toBeUndefined();
      expect(activePoolNoId[0]?.limits.windows.map((w) => [w.id, w.modelIds])).toEqual([
        [DEVIN_RATE_LIMIT_WINDOW_ID, ["claude-opus"]],
      ]);
      expect(activePoolNoId[0]?.limits.resetCredits?.availableCount).toBe(3);
      expect(activePoolNoId[0]?.redeem).toBeNull();
    }

    const activeReportNoId = collectProviderUsageLimits(
      failedStopNative.instanceId,
      [failedStopNative],
      linkedNoId,
      now,
    );
    const linkedRowNoId = activeReportNoId?.accounts.find(
      (a) => a.id === "hub-devin-credits:devin-credits.json",
    );
    const diagRowNoId = activeReportNoId?.accounts.find(
      (a) => a.id === failedStopNative.instanceId,
    );
    expect(linkedRowNoId?.limits.resetCredits?.availableCount).toBe(3);
    expect(linkedRowNoId?.resetCreditInput).toBeUndefined();
    expect(diagRowNoId?.limits.unavailable).toEqual({
      reason: "probeFailed",
      message: "Upstream 503",
    });
    expect(diagRowNoId?.limits.windows.map((w) => w.id)).toEqual([DEVIN_RATE_LIMIT_WINDOW_ID]);

    // 2) Control: positive valid linked target routes to hub in both pool and report.
    const activePoolWithId = collectLimitAccounts(
      new Map([
        [
          envId,
          {
            entry: { target: { label: "Local" } },
            serverConfig: { providers: [failedStopNative], usageLimitSources: linkedWithId },
          },
        ],
      ]),
      now,
    );
    expect(activePoolWithId).toHaveLength(1);
    expect(activePoolWithId[0]?.limits.resetCredits?.availableCount).toBe(3);
    expect(activePoolWithId[0]?.redeem).toEqual({
      environmentId: envId,
      input: {
        sourceId: UsageLimitSourceId.make("hub-devin-credits"),
        accountId: "devin-credits.json",
        creditId: "hub-credit-3",
      },
    });

    const activeReportWithId = collectProviderUsageLimits(
      failedStopNative.instanceId,
      [failedStopNative],
      linkedWithId,
      now,
    );
    expect(
      activeReportWithId?.accounts.find((a) => a.id === "hub-devin-credits:devin-credits.json")
        ?.resetCreditInput,
    ).toEqual({
      sourceId: UsageLimitSourceId.make("hub-devin-credits"),
      accountId: "devin-credits.json",
      creditId: "hub-credit-3",
    });

    // 3) Control: inactive / expired stop removes pool row and clears stop from report while retaining credits.
    for (const evalAt of [exactExpiry, afterExpiry]) {
      expect(
        collectLimitAccounts(
          new Map([
            [
              envId,
              {
                entry: { target: { label: "Local" } },
                serverConfig: { providers: [failedStopNative], usageLimitSources: linkedNoId },
              },
            ],
          ]),
          evalAt,
        ),
      ).toHaveLength(0);

      const expiredReport = collectProviderUsageLimits(
        failedStopNative.instanceId,
        [failedStopNative],
        linkedNoId,
        evalAt,
      );
      expect(
        expiredReport?.accounts.find((a) => a.id === failedStopNative.instanceId)?.limits.windows,
      ).toEqual([]);
      const expiredLinked = expiredReport?.accounts.find(
        (a) => a.id === "hub-devin-credits:devin-credits.json",
      );
      expect(expiredLinked?.limits.resetCredits?.availableCount).toBe(3);
      expect(expiredLinked?.resetCreditInput).toBeUndefined();
    }

    // 4) Control: a successful sibling native becomes the redemption fallback in both input orders.
    for (const providersOrder of [
      [failedStopNative, successfulFallbackNative],
      [successfulFallbackNative, failedStopNative],
    ]) {
      const fallbackPool = collectLimitAccounts(
        new Map([
          [
            envId,
            {
              entry: { target: { label: "Local" } },
              serverConfig: { providers: providersOrder, usageLimitSources: linkedNoId },
            },
          ],
        ]),
        now,
      );
      expect(fallbackPool).toHaveLength(1);
      expect(fallbackPool[0]?.limits.resetCredits?.availableCount).toBe(3);
      expect(fallbackPool[0]?.redeem).toEqual({
        environmentId: envId,
        input: { instanceId: successfulFallbackNative.instanceId },
      });

      const fallbackReport = collectProviderUsageLimits(
        providersOrder[0]!.instanceId,
        providersOrder,
        linkedNoId,
        now,
      );
      const healthyRow = fallbackReport?.accounts.find(
        (a) => a.id === successfulFallbackNative.instanceId,
      );
      expect(healthyRow?.limits.resetCredits?.availableCount).toBe(3);
      expect(healthyRow?.resetCreditInput).toEqual({
        instanceId: successfulFallbackNative.instanceId,
      });
    }
  });

  it("preserves routing-driver and usage-kind boundaries between claudeAgent and claude while keeping public labels and built-in merging", () => {
    const now = Date.parse("2026-09-03T12:00:00.000Z");
    const envA = EnvironmentId.make("env-a");
    const envB = EnvironmentId.make("env-b");
    const claudeAgentDriver = ProviderDriverKind.make("claudeAgent");
    const claudeDriver = ProviderDriverKind.make("claude");
    const sessionWindow = {
      id: "five_hour",
      kind: "session" as const,
      label: "5-hour",
      windowDurationMins: 300,
      resetsAt: "2026-09-03T14:00:00.000Z",
    };

    // Public usage provider kind remains "claude" for both routing drivers.
    expect(usageLimitProviderKind(claudeAgentDriver)).toBe("claude");
    expect(usageLimitProviderKind(claudeDriver)).toBe("claude");

    for (const identityMode of ["email", "fingerprint"] as const) {
      const sharedEmail = identityMode === "email" ? "same@example.com" : undefined;
      const sharedFp = identityMode === "fingerprint" ? "fp-claude-shared" : undefined;

      const nativeClaudeAgent = provider({
        driver: claudeAgentDriver,
        instanceId: ProviderInstanceId.make("claude"),
        auth: {
          status: "authenticated",
          ...(sharedEmail !== undefined ? { email: "Same@example.com" } : {}),
        },
        usageLimits: {
          checkedAt: "2026-09-03T11:00:00.000Z",
          ...(sharedFp !== undefined ? { credentialFingerprint: sharedFp } : {}),
          windows: [{ ...sessionWindow, usedPercent: 40 }],
        },
      });
      const nativeClaudeOther = provider({
        driver: claudeDriver,
        instanceId: ProviderInstanceId.make("claude_custom"),
        auth: {
          status: "authenticated",
          ...(sharedEmail !== undefined ? { email: "same@example.com" } : {}),
        },
        usageLimits: {
          checkedAt: "2026-09-03T11:30:00.000Z",
          ...(sharedFp !== undefined ? { credentialFingerprint: sharedFp } : {}),
          windows: [{ ...sessionWindow, usedPercent: 85 }],
        },
      });
      const claudeSource = decodeUsageLimitSources([
        {
          id: UsageLimitSourceId.make("hub"),
          kind: "cliproxy" as const,
          label: "hub",
          checkedAt: "2026-09-03T11:30:00.000Z",
          accounts: [
            {
              id: "claude-same@example.com.json",
              driver: claudeDriver,
              ...(sharedEmail !== undefined ? { email: sharedEmail } : {}),
              plan: "Claude Subscription",
              usageLimits: {
                checkedAt: "2026-09-03T11:30:00.000Z",
                ...(sharedFp !== undefined ? { credentialFingerprint: sharedFp } : {}),
                windows: [{ ...sessionWindow, usedPercent: 85 }],
              },
            },
          ],
        },
      ]);

      // Native claudeAgent + fresher claude source in both environment orders stay separate in accounts, pools, and reports.
      for (const presentations of [
        new Map([
          [
            envA,
            {
              entry: { target: { label: "Laptop" } },
              serverConfig: { providers: [nativeClaudeAgent], usageLimitSources: claudeSource },
            },
          ],
        ]),
        new Map([
          [
            envA,
            {
              entry: { target: { label: "Laptop" } },
              serverConfig: { providers: [], usageLimitSources: claudeSource },
            },
          ],
          [
            envB,
            {
              entry: { target: { label: "Desktop" } },
              serverConfig: { providers: [nativeClaudeAgent] },
            },
          ],
        ]),
      ]) {
        const accounts = collectLimitAccounts(presentations, now);
        expect(accounts, `${identityMode} accounts stay distinct`).toHaveLength(2);
        expect(
          accounts
            .map((a) => [a.driver, a.usageProviderKind, a.limits.windows[0]?.usedPercent])
            .sort(),
        ).toEqual([
          ["claude", "claude", 85],
          ["claudeAgent", "claude", 40],
        ]);
        const agentAccount = accounts.find((a) => a.driver === claudeAgentDriver);
        const claudeAccount = accounts.find((a) => a.driver === claudeDriver);
        expect(agentAccount?.redeem?.input).toEqual({ instanceId: "claude" });
        expect(claudeAccount?.key).toContain("hub:claude-same@example.com.json");

        const pools = collectLimitPools(accounts, now);
        expect(pools, `${identityMode} pools stay partitioned by routing driver`).toHaveLength(2);
        expect(pools.map((p) => [p.driver, p.usageProviderKind, p.accounts.length]).sort()).toEqual(
          [
            ["claude", "claude", 1],
            ["claudeAgent", "claude", 1],
          ],
        );
      }

      // Native claudeAgent + native claude in both orders stay separate in accounts, pools, and selected reports.
      for (const orderedProviders of [
        [nativeClaudeAgent, nativeClaudeOther],
        [nativeClaudeOther, nativeClaudeAgent],
      ]) {
        const accounts = collectLimitAccounts(
          new Map([
            [
              envA,
              {
                entry: { target: { label: "Laptop" } },
                serverConfig: { providers: orderedProviders },
              },
            ],
          ]),
          now,
        );
        expect(accounts).toHaveLength(2);
        expect(collectLimitPools(accounts, now)).toHaveLength(2);

        const agentReport = collectProviderUsageLimits(
          nativeClaudeAgent.instanceId,
          orderedProviders,
          claudeSource,
          now,
        );
        expect(agentReport?.accounts.map((a) => [a.id, a.driver])).toEqual([
          ["claude", "claudeAgent"],
        ]);

        const claudeReport = collectProviderUsageLimits(
          nativeClaudeOther.instanceId,
          orderedProviders,
          claudeSource,
          now,
        );
        expect(claudeReport?.accounts.map((a) => [a.id, a.driver])).toEqual([
          ["claude_custom", "claude"],
        ]);
      }
    }

    // Same-driver built-in Claude (claudeAgent native + claudeAgent hub, including equal timestamps) still merges.
    const builtInNative = provider({
      driver: claudeAgentDriver,
      instanceId: ProviderInstanceId.make("claude"),
      auth: { status: "authenticated", email: "same@example.com" },
      usageLimits: {
        checkedAt: "2026-09-03T11:30:00.000Z",
        windows: [{ ...sessionWindow, usedPercent: 40 }],
      },
    });
    const builtInHub = decodeUsageLimitSources([
      {
        id: UsageLimitSourceId.make("hub"),
        kind: "cliproxy" as const,
        label: "hub",
        checkedAt: "2026-09-03T11:30:00.000Z",
        accounts: [
          {
            id: "claude-same@example.com.json",
            driver: claudeAgentDriver,
            email: "same@example.com",
            usageLimits: {
              checkedAt: "2026-09-03T11:30:00.000Z",
              windows: [{ ...sessionWindow, usedPercent: 10 }],
            },
          },
        ],
      },
    ]);
    const builtInAccounts = collectLimitAccounts(
      new Map([
        [
          envA,
          {
            entry: { target: { label: "Laptop" } },
            serverConfig: { providers: [builtInNative], usageLimitSources: builtInHub },
          },
        ],
      ]),
      now,
    );
    expect(builtInAccounts).toHaveLength(1);
    expect(builtInAccounts[0]).toMatchObject({
      key: "env-a:claude",
      driver: "claudeAgent",
      usageProviderKind: "claude",
      redeem: { environmentId: envA, input: { instanceId: "claude" } },
    });
    expect(builtInAccounts[0]?.limits.windows[0]?.usedPercent).toBe(40);
    expect(collectLimitPools(builtInAccounts, now)).toHaveLength(1);

    // Devin vs generic ACP (same driver, different usageProviderKind) and distinct Devin drivers stay separate in both orders.
    const devinAcp = provider({
      driver: ProviderDriverKind.make("acpRegistry"),
      usageProviderKind: "devin",
      instanceId: ProviderInstanceId.make("acpRegistry_devin"),
      auth: { status: "authenticated", email: "shared@example.com" },
      usageLimits: {
        checkedAt: "2026-09-03T11:30:00.000Z",
        windows: [{ ...sessionWindow, id: "devin-daily", usedPercent: 25 }],
      },
    });
    const genericAcp = provider({
      driver: ProviderDriverKind.make("acpRegistry"),
      usageProviderKind: "acpRegistry",
      instanceId: ProviderInstanceId.make("acpRegistry_generic"),
      auth: { status: "authenticated", email: "shared@example.com" },
      usageLimits: {
        checkedAt: "2026-09-03T11:35:00.000Z",
        windows: [{ ...sessionWindow, id: "primary", usedPercent: 60 }],
      },
    });
    const directDevinDriver = provider({
      driver: ProviderDriverKind.make("devin"),
      usageProviderKind: "devin",
      instanceId: ProviderInstanceId.make("devin_direct"),
      auth: { status: "authenticated", email: "shared@example.com" },
      usageLimits: {
        checkedAt: "2026-09-03T11:40:00.000Z",
        windows: [{ ...sessionWindow, id: "devin-daily", usedPercent: 75 }],
      },
    });
    for (const ordered of [
      [devinAcp, genericAcp, directDevinDriver],
      [directDevinDriver, genericAcp, devinAcp],
    ]) {
      const acpAccounts = collectLimitAccounts(
        new Map([
          [
            envA,
            {
              entry: { target: { label: "Laptop" } },
              serverConfig: { providers: ordered },
            },
          ],
        ]),
        now,
      );
      expect(acpAccounts).toHaveLength(3);
      expect(collectLimitPools(acpAccounts, now)).toHaveLength(3);
    }
  });

  it("strips stale resetCredits from failed Devin native and source diagnostic rows while preserving stops, notices and valid linked credit reconciliation", () => {
    const now = Date.parse("2026-09-03T12:00:00.000Z");
    const stopResetAt = "2026-09-03T12:20:00.000Z";
    const exactExpiry = Date.parse(stopResetAt);
    const afterExpiry = Date.parse("2026-09-03T12:25:00.000Z");
    const envId = EnvironmentId.make("env-a");

    const makeFailedDevinNative = (
      id: string,
      resetCredits?: { readonly availableCount: number; readonly nextCreditId?: string },
      withStop = true,
    ) =>
      provider({
        instanceId: ProviderInstanceId.make(id),
        driver: ProviderDriverKind.make("acpRegistry"),
        usageProviderKind: "devin",
        displayName: "Devin Diag",
        auth: { status: "authenticated", email: "shared@example.com" },
        usageLimits: {
          checkedAt: "2026-09-03T11:59:00.000Z",
          credentialFingerprint: "fp-devin-diag-credits",
          windows: withStop
            ? [
                {
                  id: "devin-daily",
                  kind: "session",
                  label: "Daily",
                  usedPercent: 99,
                  resetsAt: "2026-09-04T00:00:00.000Z",
                  windowDurationMins: 1440,
                },
                {
                  id: DEVIN_RATE_LIMIT_WINDOW_ID,
                  kind: "session",
                  label: "Rate limit",
                  usedPercent: 100,
                  resetsAt: stopResetAt,
                  modelIds: ["claude-opus"],
                },
              ]
            : [],
          ...(resetCredits !== undefined ? { resetCredits } : {}),
          unavailable: { reason: "probeFailed", message: "Upstream 503" },
        },
      });

    const makeFailedDevinSource = (
      sourceId: string,
      accountId: string,
      resetCredits?: { readonly availableCount: number; readonly nextCreditId?: string },
      withStop = true,
    ) =>
      decodeUsageLimitSources([
        {
          id: UsageLimitSourceId.make(sourceId),
          kind: "cliproxy" as const,
          label: "Diag Hub",
          checkedAt: "2026-09-03T11:59:00.000Z",
          accounts: [
            {
              id: accountId,
              driver: ProviderDriverKind.make("acpRegistry"),
              usageProviderKind: "devin" as const,
              email: "shared@example.com",
              usageLimits: {
                checkedAt: "2026-09-03T11:59:00.000Z",
                credentialFingerprint: "fp-devin-diag-credits",
                windows: withStop
                  ? [
                      {
                        id: DEVIN_RATE_LIMIT_WINDOW_ID,
                        kind: "session" as const,
                        label: "Rate limit",
                        usedPercent: 100,
                        resetsAt: stopResetAt,
                        modelIds: ["claude-opus"],
                      },
                    ]
                  : [],
                ...(resetCredits !== undefined ? { resetCredits } : {}),
                unavailable: { reason: "probeFailed" as const, message: "Hub 503" },
              },
            },
          ],
        },
      ]);

    const makeValidLinkedSource = (
      sourceId: string,
      accountId: string,
      checkedAt: string,
      resetCredits?: { readonly availableCount: number; readonly nextCreditId?: string },
    ) =>
      decodeUsageLimitSources([
        {
          id: UsageLimitSourceId.make(sourceId),
          kind: "cliproxy" as const,
          label: "Accounts",
          checkedAt,
          accounts: [
            {
              id: accountId,
              driver: ProviderDriverKind.make("acpRegistry"),
              usageProviderKind: "devin" as const,
              email: "shared@example.com",
              usageLimits: {
                checkedAt,
                credentialFingerprint: "fp-devin-diag-credits",
                windows: [],
                ...(resetCredits !== undefined ? { resetCredits } : {}),
              },
            },
          ],
        },
      ]);

    const linkedPositiveNoId = makeValidLinkedSource(
      "hub-valid-noid",
      "devin-credits.json",
      "2026-09-03T11:58:00.000Z",
      { availableCount: 3 },
    );
    const linkedPositiveWithId = makeValidLinkedSource(
      "hub-valid-id",
      "devin-credits-id.json",
      "2026-09-03T11:57:00.000Z",
      { availableCount: 3, nextCreditId: "hub-credit-3" },
    );
    const linkedOmittedNewer = makeValidLinkedSource(
      "hub-valid-omitted",
      "devin-omitted.json",
      "2026-09-03T11:58:30.000Z",
    );
    const linkedZeroNewer = makeValidLinkedSource(
      "hub-valid-zero",
      "devin-zero.json",
      "2026-09-03T11:58:30.000Z",
      { availableCount: 0 },
    );

    const healthyNativeFallback = provider({
      instanceId: ProviderInstanceId.make("acpRegistry_devin_ok_fallback"),
      driver: ProviderDriverKind.make("acpRegistry"),
      usageProviderKind: "devin",
      displayName: "Devin Healthy",
      auth: { status: "authenticated", email: "shared@example.com" },
      usageLimits: {
        checkedAt: "2026-09-03T11:50:00.000Z",
        credentialFingerprint: "fp-devin-diag-credits",
        windows: [
          {
            id: DEVIN_RATE_LIMIT_WINDOW_ID,
            kind: "session",
            label: "Rate limit",
            usedPercent: 100,
            resetsAt: "2026-09-03T11:55:00.000Z",
            modelIds: ["claude-opus"],
          },
        ],
      },
    });

    // 1) Failed native & failed source diagnostics with positive 9 (and stale credit ID), zero, and omitted balances never expose resetCredits in report or pool before, at, or after expiry.
    const failedCreditShapes = [
      { availableCount: 9, nextCreditId: "stale-failed-credit" },
      { availableCount: 0 },
      undefined,
    ] as const;

    for (const staleCredits of failedCreditShapes) {
      const failedNative = makeFailedDevinNative("acpRegistry_devin_failed_native", staleCredits);
      const failedSource = makeFailedDevinSource(
        "hub-failed-diag",
        "failed-devin.json",
        staleCredits,
      );
      const allSources = [...failedSource, ...linkedPositiveNoId];

      for (const evalAt of [now, exactExpiry, afterExpiry]) {
        const isActive = evalAt < exactExpiry;
        const pool = collectLimitAccounts(
          new Map([
            [
              envId,
              {
                entry: { target: { label: "Local" } },
                serverConfig: { providers: [failedNative], usageLimitSources: allSources },
              },
            ],
          ]),
          evalAt,
        );
        if (isActive) {
          expect(pool).toHaveLength(1);
          expect(pool[0]?.limits.resetCredits?.availableCount).toBe(3);
          expect(pool[0]?.redeem).toBeNull();
          expect(pool[0]?.limits.windows.map((w) => w.id)).toEqual([DEVIN_RATE_LIMIT_WINDOW_ID]);
        } else {
          expect(pool).toHaveLength(0);
        }

        const report = collectProviderUsageLimits(
          failedNative.instanceId,
          [failedNative],
          allSources,
          evalAt,
        );
        const nativeDiagRow = report?.accounts.find((a) => a.id === failedNative.instanceId);
        const sourceDiagRow = report?.accounts.find(
          (a) => a.id === "hub-failed-diag:failed-devin.json",
        );
        const linkedRow = report?.accounts.find(
          (a) => a.id === "hub-valid-noid:devin-credits.json",
        );

        expect(nativeDiagRow?.limits.unavailable).toEqual({
          reason: "probeFailed",
          message: "Upstream 503",
        });
        expect(nativeDiagRow?.limits.resetCredits).toBeUndefined();
        expect(nativeDiagRow?.limits.windows.map((w) => w.id)).toEqual(
          isActive ? [DEVIN_RATE_LIMIT_WINDOW_ID] : [],
        );

        expect(sourceDiagRow?.limits.unavailable).toEqual({
          reason: "probeFailed",
          message: "Hub 503",
        });
        expect(sourceDiagRow?.limits.resetCredits).toBeUndefined();
        expect(sourceDiagRow?.resetCreditInput).toBeUndefined();

        expect(linkedRow?.limits.resetCredits?.availableCount).toBe(3);
        expect(linkedRow?.resetCreditInput).toBeUndefined();
      }

      // Standalone failed native + failed source without any valid linked reading: zero credits everywhere.
      const standalonePool = collectLimitAccounts(
        new Map([
          [
            envId,
            {
              entry: { target: { label: "Local" } },
              serverConfig: { providers: [failedNative], usageLimitSources: failedSource },
            },
          ],
        ]),
        now,
      );
      expect(standalonePool).toHaveLength(1);
      expect(standalonePool[0]?.limits.resetCredits).toBeUndefined();
      expect(standalonePool[0]?.redeem).toBeNull();

      // Failed native without stop carrying stale positive 9 also drops resetCredits in report.
      const failedNoStopNative = makeFailedDevinNative(
        "acpRegistry_devin_failed_nostop",
        staleCredits,
        false,
      );
      const failedNoStopReport = collectProviderUsageLimits(
        failedNoStopNative.instanceId,
        [failedNoStopNative],
        [],
        now,
      );
      expect(failedNoStopReport?.accounts[0]?.limits.resetCredits).toBeUndefined();
      expect(failedNoStopReport?.accounts[0]?.limits.windows).toEqual([]);
    }

    // 2) Successful credit reconciliation controls across failed native interference:
    const failedNineNative = makeFailedDevinNative("acpRegistry_devin_failed_nine", {
      availableCount: 9,
    });
    // 2a) Positive with hub credit ID + newer successful omission retains explicit hub credit and action; failed native never supersedes.
    const omittedReport = collectProviderUsageLimits(
      failedNineNative.instanceId,
      [failedNineNative],
      [...linkedPositiveWithId, ...linkedOmittedNewer],
      now,
    );
    const omittedSourceRow = omittedReport?.accounts.find((a) => a.sourceLabel === "CLI Proxy");
    expect(omittedSourceRow?.limits.resetCredits?.availableCount).toBe(3);
    expect(omittedSourceRow?.resetCreditInput).toEqual({
      sourceId: UsageLimitSourceId.make("hub-valid-id"),
      accountId: "devin-credits-id.json",
      creditId: "hub-credit-3",
    });
    expect(
      omittedReport?.accounts.find((a) => a.id === failedNineNative.instanceId)?.limits
        .resetCredits,
    ).toBeUndefined();

    // 2b) Newer successful zero clears older hub action; failed native positive 9 never overrides zero.
    const zeroPool = collectLimitAccounts(
      new Map([
        [
          envId,
          {
            entry: { target: { label: "Local" } },
            serverConfig: {
              providers: [failedNineNative],
              usageLimitSources: [...linkedPositiveWithId, ...linkedZeroNewer],
            },
          },
        ],
      ]),
      now,
    );
    expect(zeroPool).toHaveLength(1);
    expect(zeroPool[0]?.limits.resetCredits?.availableCount).toBe(0);
    expect(zeroPool[0]?.redeem).toBeNull();

    // 2c) Successful native fallback routes redemption when linked has no ID, while failed native diagnostic still drops stale credits.
    for (const orderedProviders of [
      [failedNineNative, healthyNativeFallback],
      [healthyNativeFallback, failedNineNative],
    ]) {
      const fallbackPool = collectLimitAccounts(
        new Map([
          [
            envId,
            {
              entry: { target: { label: "Local" } },
              serverConfig: {
                providers: orderedProviders,
                usageLimitSources: linkedPositiveNoId,
              },
            },
          ],
        ]),
        now,
      );
      expect(fallbackPool).toHaveLength(1);
      expect(fallbackPool[0]?.limits.resetCredits?.availableCount).toBe(3);
      expect(fallbackPool[0]?.redeem).toEqual({
        environmentId: envId,
        input: { instanceId: healthyNativeFallback.instanceId },
      });
    }
  });

  it("disambiguates colliding anonymous cross-driver hub public keys deterministically while preserving ordinary keys, input order, same-driver dedup and raw redemption IDs", () => {
    const now = Date.parse("2026-09-03T12:00:00.000Z");
    const envA = EnvironmentId.make("env-a");
    const envB = EnvironmentId.make("env-b");
    const claudeAgentDriver = ProviderDriverKind.make("claudeAgent");
    const claudeDirectDriver = ProviderDriverKind.make("claude");
    const sessionWindow = {
      id: "session",
      kind: "session" as const,
      label: "Session",
      usedPercent: 25,
      resetsAt: "2026-09-03T16:00:00.000Z",
    };

    const claudeAgentInstance = provider({
      driver: claudeAgentDriver,
      instanceId: ProviderInstanceId.make("claude"),
    });
    const claudeDirectInstance = provider({
      driver: claudeDirectDriver,
      instanceId: ProviderInstanceId.make("claude_direct"),
    });

    const cases = [
      { accountId: "login.json", workspaceId: undefined },
      { accountId: "team:a%25b:login.json", workspaceId: "ws:1%3A2" },
    ] as const;

    for (const { accountId, workspaceId } of cases) {
      const claudeAgentAcct = {
        id: accountId,
        ...(workspaceId !== undefined ? { workspaceId } : {}),
        driver: claudeAgentDriver,
        usageLimits: {
          checkedAt: "2026-09-03T11:55:00.000Z",
          windows: [{ ...sessionWindow, usedPercent: 20 }],
          resetCredits: { availableCount: 2, nextCreditId: "credit-claude-agent" },
        },
      };
      const claudeDirectAcct = {
        id: accountId,
        ...(workspaceId !== undefined ? { workspaceId } : {}),
        driver: claudeDirectDriver,
        usageLimits: {
          checkedAt: "2026-09-03T11:56:00.000Z",
          windows: [{ ...sessionWindow, usedPercent: 75 }],
          resetCredits: { availableCount: 4, nextCreditId: "credit-claude-direct" },
        },
      };

      const mappingsByOrder: Array<Map<string, string>> = [];
      for (const pair of [
        [claudeAgentAcct, claudeDirectAcct],
        [claudeDirectAcct, claudeAgentAcct],
      ]) {
        const remoteSources = decodeUsageLimitSources([
          {
            id: UsageLimitSourceId.make("shared-hub"),
            kind: "cliproxy" as const,
            label: "Shared Hub",
            origin: "https://hub.example",
            endpoint: "https://hub.example",
            checkedAt: "2026-09-03T11:56:00.000Z",
            accounts: pair,
          },
        ]);
        const accounts = collectLimitAccounts(
          new Map([
            [
              envA,
              {
                entry: { target: { label: "Laptop" } },
                serverConfig: {
                  providers: [claudeAgentInstance, claudeDirectInstance],
                  usageLimitSources: remoteSources,
                },
              },
            ],
          ]),
          now,
        );

        expect(accounts).toHaveLength(2);
        expect(accounts.map((a) => a.driver)).toEqual(pair.map((a) => a.driver));
        expect(new Set(accounts.map((a) => a.key)).size).toBe(2);

        const byDriver = new Map(accounts.map((a) => [a.driver, a] as const));
        const agentEntry = byDriver.get(claudeAgentDriver)!;
        const directEntry = byDriver.get(claudeDirectDriver)!;
        expect(agentEntry.usageProviderKind).toBe("claude");
        expect(directEntry.usageProviderKind).toBe("claude");
        expect(accounts.find((a) => a.key === agentEntry.key)).toBe(agentEntry);
        expect(accounts.find((a) => a.key === directEntry.key)).toBe(directEntry);
        expect(agentEntry.redeem).toEqual({
          environmentId: envA,
          input: {
            sourceId: UsageLimitSourceId.make("shared-hub"),
            accountId,
            creditId: "credit-claude-agent",
          },
        });
        expect(directEntry.redeem).toEqual({
          environmentId: envA,
          input: {
            sourceId: UsageLimitSourceId.make("shared-hub"),
            accountId,
            creditId: "credit-claude-direct",
          },
        });
        expect(agentEntry.limits.windows[0]?.usedPercent).toBe(20);
        expect(directEntry.limits.windows[0]?.usedPercent).toBe(75);
        expect(collectLimitPools(accounts, now)).toHaveLength(2);

        // Selected reports already partition by driver and kind.
        const agentReport = collectProviderUsageLimits(
          claudeAgentInstance.instanceId,
          [claudeAgentInstance, claudeDirectInstance],
          remoteSources,
          now,
        );
        const directReport = collectProviderUsageLimits(
          claudeDirectInstance.instanceId,
          [claudeAgentInstance, claudeDirectInstance],
          remoteSources,
          now,
        );
        expect(agentReport?.accounts.map((a) => [a.driver, a.resetCreditInput])).toEqual([
          [
            claudeAgentDriver,
            {
              sourceId: UsageLimitSourceId.make("shared-hub"),
              accountId,
              creditId: "credit-claude-agent",
            },
          ],
        ]);
        expect(directReport?.accounts.map((a) => [a.driver, a.resetCreditInput])).toEqual([
          [
            claudeDirectDriver,
            {
              sourceId: UsageLimitSourceId.make("shared-hub"),
              accountId,
              creditId: "credit-claude-direct",
            },
          ],
        ]);

        mappingsByOrder.push(new Map(accounts.map((a) => [a.driver, a.key] as const)));
      }
      expect([...mappingsByOrder[0]!.entries()].sort()).toEqual(
        [...mappingsByOrder[1]!.entries()].sort(),
      );
    }

    // Controls: ordinary non-colliding single-driver key stays plain, same-driver remote dedup across environments stays plain, Devin keeps devin: prefix.
    const controlRemoteA = decodeUsageLimitSources([
      {
        id: UsageLimitSourceId.make("hub-a"),
        kind: "cliproxy" as const,
        label: "Hub A",
        origin: "https://hub.example",
        endpoint: "https://hub.example",
        checkedAt: "2026-09-03T11:55:00.000Z",
        accounts: [
          {
            id: "login.json",
            driver: claudeAgentDriver,
            usageLimits: {
              checkedAt: "2026-09-03T11:55:00.000Z",
              windows: [{ ...sessionWindow, usedPercent: 30 }],
            },
          },
          {
            id: "login.json",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin" as const,
            usageLimits: {
              checkedAt: "2026-09-03T11:55:00.000Z",
              windows: [{ ...sessionWindow, id: "devin-daily", usedPercent: 40 }],
            },
          },
        ],
      },
    ]);
    const controlRemoteB = decodeUsageLimitSources([
      {
        id: UsageLimitSourceId.make("hub-b"),
        kind: "cliproxy" as const,
        label: "Hub B",
        origin: "https://hub.example",
        endpoint: "https://hub.example",
        checkedAt: "2026-09-03T11:57:00.000Z",
        accounts: [
          {
            id: "login.json",
            driver: claudeAgentDriver,
            usageLimits: {
              checkedAt: "2026-09-03T11:57:00.000Z",
              windows: [{ ...sessionWindow, usedPercent: 35 }],
            },
          },
        ],
      },
    ]);
    const controlAccounts = collectLimitAccounts(
      new Map([
        [
          envA,
          {
            entry: { target: { label: "Laptop" } },
            serverConfig: { providers: [], usageLimitSources: controlRemoteA },
          },
        ],
        [
          envB,
          {
            entry: { target: { label: "Desktop" } },
            serverConfig: { providers: [], usageLimitSources: controlRemoteB },
          },
        ],
      ]),
      now,
    );
    expect(controlAccounts).toHaveLength(2);
    expect(controlAccounts.find((a) => a.driver === claudeAgentDriver)?.key).toBe(
      "https://hub.example:login.json",
    );
    expect(controlAccounts.find((a) => a.usageProviderKind === "devin")?.key).toBe(
      "devin:https://hub.example:login.json",
    );
  });

  it("rebuilds open Devin reports against evaluationMs while preserving opening createdAt across native, linked, mixed orders, workspace isolation and staggered expiries", () => {
    const openedAt = Date.parse("2026-09-03T12:00:00.000Z");
    const wholeResetAt = "2026-09-03T12:20:00.000Z";
    const modelResetAt = "2026-09-03T12:45:00.000Z";
    const beforeWhole = Date.parse("2026-09-03T12:19:59.000Z");
    const atWhole = Date.parse(wholeResetAt);
    const midWindow = Date.parse("2026-09-03T12:31:00.000Z");
    const atModel = Date.parse(modelResetAt);
    const afterModel = Date.parse("2026-09-03T12:50:00.000Z");

    const nativeWhole = provider({
      instanceId: ProviderInstanceId.make("acpRegistry_devin_whole"),
      driver: ProviderDriverKind.make("acpRegistry"),
      usageProviderKind: "devin",
      displayName: "Devin Whole",
      auth: { status: "authenticated", email: "shared@example.com" },
      usageLimits: {
        checkedAt: "2026-09-03T11:50:00.000Z",
        credentialFingerprint: "fp-overlap",
        windows: [
          { ...dailyWindow, usedPercent: 25 },
          {
            id: DEVIN_RATE_LIMIT_WINDOW_ID,
            kind: "session",
            label: "Rate limit",
            usedPercent: 100,
            resetsAt: wholeResetAt,
          },
        ],
        resetCredits: { availableCount: 2 },
      },
    });
    const nativeModel = provider({
      instanceId: ProviderInstanceId.make("acpRegistry_devin_model"),
      driver: ProviderDriverKind.make("acpRegistry"),
      usageProviderKind: "devin",
      displayName: "Devin Model",
      auth: { status: "authenticated", email: "shared@example.com" },
      usageLimits: {
        checkedAt: "2026-09-03T11:58:00.000Z",
        credentialFingerprint: "fp-overlap",
        windows: [
          { ...dailyWindow, usedPercent: 40 },
          { ...weeklyExhausted, usedPercent: 55 },
          {
            id: DEVIN_RATE_LIMIT_WINDOW_ID,
            kind: "session",
            label: "Rate limit",
            usedPercent: 100,
            resetsAt: modelResetAt,
            modelIds: ["swe-2"],
          },
        ],
      },
    });
    const sourceWhole = decodeUsageLimitSources([
      {
        id: UsageLimitSourceId.make("hub-whole"),
        kind: "cliproxy" as const,
        label: "Hub Whole",
        checkedAt: "2026-09-03T11:50:00.000Z",
        accounts: [
          {
            id: "devin-whole.json",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin" as const,
            email: "shared@example.com",
            usageLimits: {
              checkedAt: "2026-09-03T11:50:00.000Z",
              credentialFingerprint: "fp-overlap",
              windows: [
                { ...dailyWindow, usedPercent: 25 },
                {
                  id: DEVIN_RATE_LIMIT_WINDOW_ID,
                  kind: "session" as const,
                  label: "Rate limit",
                  usedPercent: 100,
                  resetsAt: wholeResetAt,
                },
              ],
              resetCredits: { availableCount: 2, nextCreditId: "hub-credit-2" },
            },
          },
        ],
      },
    ]);
    const sourceModel = decodeUsageLimitSources([
      {
        id: UsageLimitSourceId.make("hub-model"),
        kind: "cliproxy" as const,
        label: "Hub Model",
        checkedAt: "2026-09-03T11:58:00.000Z",
        accounts: [
          {
            id: "devin-model.json",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin" as const,
            email: "shared@example.com",
            usageLimits: {
              checkedAt: "2026-09-03T11:58:00.000Z",
              credentialFingerprint: "fp-overlap",
              windows: [
                { ...dailyWindow, usedPercent: 40 },
                { ...weeklyExhausted, usedPercent: 55 },
                {
                  id: DEVIN_RATE_LIMIT_WINDOW_ID,
                  kind: "session" as const,
                  label: "Rate limit",
                  usedPercent: 100,
                  resetsAt: modelResetAt,
                  modelIds: ["swe-2"],
                },
              ],
            },
          },
        ],
      },
    ]);
    const sourceOnlySelected = provider({
      instanceId: ProviderInstanceId.make("acpRegistry_devin_selected"),
      driver: ProviderDriverKind.make("acpRegistry"),
      usageProviderKind: "devin",
      displayName: "Devin",
      auth: { status: "authenticated" },
      usageLimits: undefined,
    });

    const topologies = [
      {
        name: "native-only whole-first",
        selectedId: nativeWhole.instanceId,
        providers: [nativeWhole, nativeModel],
        sources: [] as UsageLimitSourceSnapshots,
      },
      {
        name: "native-only model-first",
        selectedId: nativeModel.instanceId,
        providers: [nativeModel, nativeWhole],
        sources: [] as UsageLimitSourceSnapshots,
      },
      {
        name: "linked-only whole-first",
        selectedId: sourceOnlySelected.instanceId,
        providers: [sourceOnlySelected],
        sources: [...sourceWhole, ...sourceModel],
      },
      {
        name: "linked-only model-first",
        selectedId: sourceOnlySelected.instanceId,
        providers: [sourceOnlySelected],
        sources: [...sourceModel, ...sourceWhole],
      },
      {
        name: "mixed native-whole + linked-model",
        selectedId: nativeWhole.instanceId,
        providers: [nativeWhole],
        sources: sourceModel,
      },
      {
        name: "mixed native-model + linked-whole",
        selectedId: nativeModel.instanceId,
        providers: [nativeModel],
        sources: sourceWhole,
      },
    ] as const;

    for (const topology of topologies) {
      expect(
        nextProviderUsageLimitsDeadlineMs(
          topology.selectedId,
          topology.providers,
          topology.sources,
          openedAt,
        ),
        topology.name,
      ).toBe(atWhole);
      expect(
        nextProviderUsageLimitsDeadlineMs(
          topology.selectedId,
          topology.providers,
          topology.sources,
          atWhole,
        ),
        topology.name,
      ).toBe(atModel);
      expect(
        nextProviderUsageLimitsDeadlineMs(
          topology.selectedId,
          topology.providers,
          topology.sources,
          atModel,
        ),
        topology.name,
      ).toBeNull();

      const beforeReport = collectProviderUsageLimits(
        topology.selectedId,
        topology.providers,
        topology.sources,
        openedAt,
        beforeWhole,
      );
      expect(beforeReport?.createdAt, topology.name).toBe("2026-09-03T12:00:00.000Z");
      const beforeStop = beforeReport?.accounts[0]?.limits.windows.find(
        (w) => w.id === DEVIN_RATE_LIMIT_WINDOW_ID,
      );
      expect(beforeStop?.modelIds, topology.name).toBeUndefined();
      expect(beforeStop?.resetsAt, topology.name).toBe(modelResetAt);
      expect(beforeReport?.accounts[0]?.limits.resetCredits?.availableCount, topology.name).toBe(2);

      for (const evalAt of [atWhole, midWindow]) {
        const midReport = collectProviderUsageLimits(
          topology.selectedId,
          topology.providers,
          topology.sources,
          openedAt,
          evalAt,
        );
        expect(midReport?.createdAt, topology.name).toBe("2026-09-03T12:00:00.000Z");
        const midStop = midReport?.accounts[0]?.limits.windows.find(
          (w) => w.id === DEVIN_RATE_LIMIT_WINDOW_ID,
        );
        expect(midStop?.modelIds, topology.name).toEqual(["swe-2"]);
        expect(midStop?.resetsAt, topology.name).toBe(modelResetAt);
        expect(
          midReport?.accounts[0]?.limits.windows
            .filter((w) => w.id !== DEVIN_RATE_LIMIT_WINDOW_ID)
            .map((w) => [w.id, w.usedPercent]),
          topology.name,
        ).toEqual([
          ["devin-daily", 40],
          ["devin-weekly", 55],
        ]);
        expect(midReport?.accounts[0]?.limits.resetCredits?.availableCount, topology.name).toBe(2);
      }

      for (const evalAt of [atModel, afterModel]) {
        const clearReport = collectProviderUsageLimits(
          topology.selectedId,
          topology.providers,
          topology.sources,
          openedAt,
          evalAt,
        );
        expect(clearReport?.createdAt, topology.name).toBe("2026-09-03T12:00:00.000Z");
        expect(
          clearReport?.accounts[0]?.limits.windows.find((w) => w.id === DEVIN_RATE_LIMIT_WINDOW_ID),
          topology.name,
        ).toBeUndefined();
        expect(
          clearReport?.accounts[0]?.limits.windows.map((w) => [w.id, w.usedPercent]),
          topology.name,
        ).toEqual([
          ["devin-daily", 40],
          ["devin-weekly", 55],
        ]);
        expect(clearReport?.accounts[0]?.limits.resetCredits?.availableCount, topology.name).toBe(
          2,
        );
      }
    }

    // Provider isolation & idle-0% exclusion in nextProviderUsageLimitsDeadlineMs.
    const genericAcp = provider({
      instanceId: ProviderInstanceId.make("acpRegistry_generic_iso"),
      driver: ProviderDriverKind.make("acpRegistry"),
      usageProviderKind: "acpRegistry",
      usageLimits: {
        checkedAt: "2026-09-03T11:55:00.000Z",
        windows: [
          {
            id: DEVIN_RATE_LIMIT_WINDOW_ID,
            kind: "session",
            label: "Rate limit",
            usedPercent: 100,
            resetsAt: "2026-09-03T12:05:00.000Z",
          },
        ],
      },
    });
    const idleDevin = provider({
      instanceId: ProviderInstanceId.make("acpRegistry_devin_idle"),
      driver: ProviderDriverKind.make("acpRegistry"),
      usageProviderKind: "devin",
      usageLimits: {
        checkedAt: "2026-09-03T11:55:00.000Z",
        windows: [
          { ...dailyWindow, usedPercent: 10 },
          {
            id: DEVIN_RATE_LIMIT_WINDOW_ID,
            kind: "session",
            label: "Rate limit",
            usedPercent: 0,
            resetsAt: "2026-09-03T12:01:00.000Z",
          },
        ],
      },
    });
    expect(
      nextProviderUsageLimitsDeadlineMs(
        genericAcp.instanceId,
        [genericAcp, nativeWhole],
        sourceModel,
        openedAt,
      ),
    ).toBeNull();
    expect(
      nextProviderUsageLimitsDeadlineMs(
        nativeWhole.instanceId,
        [genericAcp, idleDevin, nativeWhole],
        sourceModel,
        openedAt,
      ),
    ).toBe(atWhole);

    // Workspace isolation: ws-a expires at 12:20 while ws-b retains its own 12:45 stop.
    const wsA = provider({
      instanceId: ProviderInstanceId.make("acpRegistry_devin_wsa"),
      driver: ProviderDriverKind.make("acpRegistry"),
      usageProviderKind: "devin",
      auth: { status: "authenticated", email: "shared@example.com", workspaceId: "ws-a" },
      usageLimits: {
        checkedAt: "2026-09-03T11:55:00.000Z",
        windows: [
          { ...dailyWindow, usedPercent: 20 },
          {
            id: DEVIN_RATE_LIMIT_WINDOW_ID,
            kind: "session",
            label: "Rate limit",
            usedPercent: 100,
            resetsAt: wholeResetAt,
          },
        ],
      },
    });
    const wsB = provider({
      instanceId: ProviderInstanceId.make("acpRegistry_devin_wsb"),
      driver: ProviderDriverKind.make("acpRegistry"),
      usageProviderKind: "devin",
      auth: { status: "authenticated", email: "shared@example.com", workspaceId: "ws-b" },
      usageLimits: {
        checkedAt: "2026-09-03T11:55:00.000Z",
        windows: [
          { ...dailyWindow, usedPercent: 30 },
          {
            id: DEVIN_RATE_LIMIT_WINDOW_ID,
            kind: "session",
            label: "Rate limit",
            usedPercent: 100,
            resetsAt: modelResetAt,
            modelIds: ["swe-2"],
          },
        ],
      },
    });
    const wsReportMid = collectProviderUsageLimits(
      wsA.instanceId,
      [wsA, wsB],
      [],
      openedAt,
      midWindow,
    );
    expect(wsReportMid?.createdAt).toBe("2026-09-03T12:00:00.000Z");
    expect(wsReportMid?.accounts).toHaveLength(2);
    expect(
      wsReportMid?.accounts
        .find((a) => a.id === wsA.instanceId)
        ?.limits.windows.some((w) => w.id === DEVIN_RATE_LIMIT_WINDOW_ID),
    ).toBe(false);
    expect(
      wsReportMid?.accounts
        .find((a) => a.id === wsB.instanceId)
        ?.limits.windows.find((w) => w.id === DEVIN_RATE_LIMIT_WINDOW_ID)?.modelIds,
    ).toEqual(["swe-2"]);
  });

  it("disambiguates colliding anonymous direct and ACP Devin remote source keys and preserves warning ownership", () => {
    const evalNow = Date.parse("2026-09-03T12:00:00.000Z");
    const envA = EnvironmentId.make("env-a");
    const directDevinDriver = ProviderDriverKind.make("devin");
    const acpRegistryDriver = ProviderDriverKind.make("acpRegistry");
    const dailyWindow = {
      id: "devin-daily",
      kind: "session" as const,
      label: "Daily",
      usedPercent: 25,
      resetsAt: "2026-09-04T00:00:00.000Z",
    };

    const cases = [
      { accountId: "login.json", workspaceId: undefined },
      { accountId: "team:a%25b:login.json", workspaceId: "ws:1%3A2" },
    ] as const;

    for (const { accountId, workspaceId } of cases) {
      const directAcct = {
        id: accountId,
        ...(workspaceId !== undefined ? { workspaceId } : {}),
        driver: directDevinDriver,
        usageProviderKind: "devin" as const,
        usageLimits: {
          checkedAt: "2026-09-03T11:55:00.000Z",
          windows: [{ ...dailyWindow, usedPercent: 20 }],
          resetCredits: { availableCount: 2, nextCreditId: "credit-devin-direct" },
        },
      };
      const acpAcct = {
        id: accountId,
        ...(workspaceId !== undefined ? { workspaceId } : {}),
        driver: acpRegistryDriver,
        usageProviderKind: "devin" as const,
        usageLimits: {
          checkedAt: "2026-09-03T11:56:00.000Z",
          windows: [{ ...dailyWindow, usedPercent: 75 }],
          resetCredits: { availableCount: 4, nextCreditId: "credit-devin-acp" },
        },
      };

      const keysByOrder: Array<Map<string, string>> = [];
      for (const pair of [
        [directAcct, acpAcct],
        [acpAcct, directAcct],
      ]) {
        const remoteSources = decodeUsageLimitSources([
          {
            id: UsageLimitSourceId.make("shared-devin-hub"),
            kind: "cliproxy" as const,
            label: "Shared Hub",
            origin: "https://hub.example",
            endpoint: "https://hub.example",
            checkedAt: "2026-09-03T11:56:00.000Z",
            accounts: pair,
          },
        ]);
        const presentations = new Map([
          [
            envA,
            {
              entry: { target: { label: "Laptop" } },
              serverConfig: { providers: [], usageLimitSources: remoteSources },
            },
          ],
        ]);
        const accounts = collectLimitAccounts(presentations, evalNow);
        expect(accounts).toHaveLength(2);
        expect(accounts.map((a) => a.driver)).toEqual(pair.map((a) => a.driver));
        expect(new Set(accounts.map((a) => a.key)).size).toBe(2);

        const byDriver = new Map(accounts.map((a) => [a.driver, a] as const));
        const directEntry = byDriver.get(directDevinDriver)!;
        const acpEntry = byDriver.get(acpRegistryDriver)!;
        expect(directEntry.usageProviderKind).toBe("devin");
        expect(acpEntry.usageProviderKind).toBe("devin");
        expect(accounts.find((a) => a.key === directEntry.key)).toBe(directEntry);
        expect(accounts.find((a) => a.key === acpEntry.key)).toBe(acpEntry);
        expect(directEntry.redeem).toEqual({
          environmentId: envA,
          input: {
            sourceId: UsageLimitSourceId.make("shared-devin-hub"),
            accountId,
            creditId: "credit-devin-direct",
          },
        });
        expect(acpEntry.redeem).toEqual({
          environmentId: envA,
          input: {
            sourceId: UsageLimitSourceId.make("shared-devin-hub"),
            accountId,
            creditId: "credit-devin-acp",
          },
        });
        expect(collectLimitPools(accounts, evalNow)).toHaveLength(2);
        keysByOrder.push(
          new Map([
            [String(directDevinDriver), directEntry.key],
            [String(acpRegistryDriver), acpEntry.key],
          ]),
        );
      }
      expect(keysByOrder[0]).toEqual(keysByOrder[1]);

      // Ordinary single-driver Devin remote key and same-driver remote dedup remain unqualified devin: keys.
      const sameDriverSources = decodeUsageLimitSources([
        {
          id: UsageLimitSourceId.make("hub-1"),
          kind: "cliproxy" as const,
          label: "Hub 1",
          origin: "https://hub.example",
          endpoint: "https://hub.example",
          checkedAt: "2026-09-03T11:55:00.000Z",
          accounts: [acpAcct],
        },
        {
          id: UsageLimitSourceId.make("hub-2"),
          kind: "cliproxy" as const,
          label: "Hub 2",
          origin: "https://hub.example",
          endpoint: "https://hub.example",
          checkedAt: "2026-09-03T11:58:00.000Z",
          accounts: [
            {
              ...acpAcct,
              usageLimits: { ...acpAcct.usageLimits, checkedAt: "2026-09-03T11:58:00.000Z" },
            },
          ],
        },
      ]);
      const dedupedAccounts = collectLimitAccounts(
        new Map([
          [
            envA,
            {
              entry: { target: { label: "Laptop" } },
              serverConfig: { providers: [], usageLimitSources: sameDriverSources },
            },
          ],
        ]),
        evalNow,
      );
      expect(dedupedAccounts).toHaveLength(1);
      expect(dedupedAccounts[0]?.key.startsWith("devin:")).toBe(true);

      // Active-stop warning ownership across both identical and different diagnostic messages in both orders.
      const messagePairs = [
        {
          label: "distinct messages",
          directMessage: "Direct Devin quota read failed.",
          acpMessage: "ACP Devin quota read failed.",
        },
        {
          label: "identical messages",
          directMessage: "Shared Devin quota read failed.",
          acpMessage: "Shared Devin quota read failed.",
        },
      ] as const;

      for (const msgCase of messagePairs) {
        const directStopAcct = {
          id: accountId,
          ...(workspaceId !== undefined ? { workspaceId } : {}),
          driver: directDevinDriver,
          usageProviderKind: "devin" as const,
          usageLimits: {
            checkedAt: "2026-09-03T11:55:00.000Z",
            unavailable: { reason: "probeFailed" as const, message: msgCase.directMessage },
            windows: [
              {
                id: DEVIN_RATE_LIMIT_WINDOW_ID,
                kind: "session" as const,
                label: "Rate limit",
                usedPercent: 100,
                resetsAt: "2026-09-03T12:20:00.000Z",
                modelIds: ["swe-direct"],
              },
            ],
          },
        };
        const acpStopAcct = {
          id: accountId,
          ...(workspaceId !== undefined ? { workspaceId } : {}),
          driver: acpRegistryDriver,
          usageProviderKind: "devin" as const,
          usageLimits: {
            checkedAt: "2026-09-03T11:56:00.000Z",
            unavailable: { reason: "probeFailed" as const, message: msgCase.acpMessage },
            windows: [
              {
                id: DEVIN_RATE_LIMIT_WINDOW_ID,
                kind: "session" as const,
                label: "Rate limit",
                usedPercent: 100,
                resetsAt: "2026-09-03T12:40:00.000Z",
                modelIds: ["swe-acp"],
              },
            ],
          },
        };

        const aliasesByOrder: Array<Map<string, string>> = [];
        for (const pair of [
          [directStopAcct, acpStopAcct],
          [acpStopAcct, directStopAcct],
        ]) {
          const stopSources = decodeUsageLimitSources([
            {
              id: UsageLimitSourceId.make("shared-stop-hub"),
              kind: "cliproxy" as const,
              label: "Shared Hub",
              origin: "https://hub.example",
              endpoint: "https://hub.example",
              checkedAt: "2026-09-03T11:56:00.000Z",
              accounts: pair,
            },
          ]);
          const presentations = new Map([
            [
              envA,
              {
                entry: { target: { label: "Laptop" } },
                serverConfig: { providers: [], usageLimitSources: stopSources },
              },
            ],
          ]);
          const stopAccounts = collectLimitAccounts(presentations, evalNow);
          expect(stopAccounts, msgCase.label).toHaveLength(2);
          const identities = collectDevinDisplayIdentities(
            presentations,
            undefined,
            evalNow,
            stopAccounts,
          );
          const directStopAccount = stopAccounts.find((a) => a.driver === directDevinDriver)!;
          const acpStopAccount = stopAccounts.find((a) => a.driver === acpRegistryDriver)!;
          expect(
            directStopAccount.limits.windows.find((w) => w.id === DEVIN_RATE_LIMIT_WINDOW_ID)
              ?.modelIds,
          ).toEqual(["swe-direct"]);
          expect(
            acpStopAccount.limits.windows.find((w) => w.id === DEVIN_RATE_LIMIT_WINDOW_ID)
              ?.modelIds,
          ).toEqual(["swe-acp"]);
          expect(
            devinLimitsPresentation(directStopAccount.limits, evalNow).status?.description,
          ).toContain("swe-direct");
          expect(
            devinLimitsPresentation(acpStopAccount.limits, evalNow).status?.description,
          ).toContain("swe-acp");

          const directAlias = identities.accountLabels.get(directStopAccount.key);
          const acpAlias = identities.accountLabels.get(acpStopAccount.key);
          expect(directAlias, msgCase.label).toBeDefined();
          expect(acpAlias, msgCase.label).toBeDefined();
          expect(directAlias, msgCase.label).not.toBe(acpAlias);
          expect(identities.notices, msgCase.label).toHaveLength(2);
          expect(identities.notices, msgCase.label).toContain(
            `Shared Hub · ${directAlias}: ${msgCase.directMessage}`,
          );
          expect(identities.notices, msgCase.label).toContain(
            `Shared Hub · ${acpAlias}: ${msgCase.acpMessage}`,
          );
          aliasesByOrder.push(
            new Map([
              [String(directDevinDriver), directAlias!],
              [String(acpRegistryDriver), acpAlias!],
            ]),
          );
        }
        expect(aliasesByOrder[0], msgCase.label).toEqual(aliasesByOrder[1]);
      }
    }
  });

  it("strips stale zero and positive resetCredits and credit IDs from failed standalone Codex and generic ACP source diagnostics", () => {
    const evalNow = Date.parse("2026-09-03T12:00:00.000Z");
    const specs = [
      {
        label: "codex",
        driver: ProviderDriverKind.make("codex"),
        instanceId: ProviderInstanceId.make("codex"),
      },
      {
        label: "generic ACP",
        driver: ProviderDriverKind.make("acpRegistry"),
        instanceId: ProviderInstanceId.make("acpRegistry_generic"),
      },
    ] as const;

    for (const spec of specs) {
      const selectedNative = provider({
        instanceId: spec.instanceId,
        driver: spec.driver,
        usageLimits: undefined,
      });
      const unavailable = {
        reason: "probeFailed" as const,
        message: `${spec.label} hub probe failed.`,
      };
      const sources = decodeUsageLimitSources([
        {
          id: UsageLimitSourceId.make("hub-diag"),
          kind: "cliproxy" as const,
          label: "Hub Diag",
          checkedAt: "2026-09-03T11:58:00.000Z",
          accounts: [
            {
              id: "failed-positive-with-id",
              driver: spec.driver,
              email: "fail-pos-id@example.com",
              usageLimits: {
                checkedAt: "2026-09-03T11:58:00.000Z",
                unavailable,
                windows: [],
                resetCredits: { availableCount: 5, nextCreditId: "stale-credit-id" },
              },
            },
            {
              id: "failed-positive-no-id",
              driver: spec.driver,
              email: "fail-pos@example.com",
              usageLimits: {
                checkedAt: "2026-09-03T11:58:00.000Z",
                unavailable,
                windows: [],
                resetCredits: { availableCount: 3 },
              },
            },
            {
              id: "failed-zero",
              driver: spec.driver,
              email: "fail-zero@example.com",
              usageLimits: {
                checkedAt: "2026-09-03T11:58:00.000Z",
                unavailable,
                windows: [],
                resetCredits: { availableCount: 0 },
              },
            },
            {
              id: "ok-windowless",
              driver: spec.driver,
              email: "ok-windowless@example.com",
              usageLimits: {
                checkedAt: "2026-09-03T11:58:00.000Z",
                windows: [],
                resetCredits: { availableCount: 2, nextCreditId: "live-credit-id" },
              },
            },
          ],
        },
      ]);

      const report = collectProviderUsageLimits(
        spec.instanceId,
        [selectedNative],
        sources,
        evalNow,
      );
      expect(report, spec.label).not.toBeNull();

      for (const failedId of [
        "hub-diag:failed-positive-with-id",
        "hub-diag:failed-positive-no-id",
        "hub-diag:failed-zero",
      ]) {
        const row = report!.accounts.find((a) => a.id === failedId);
        expect(row, `${spec.label} ${failedId}`).toBeDefined();
        expect(row?.limits.unavailable, `${spec.label} ${failedId} notice`).toEqual(unavailable);
        expect(
          row?.limits.resetCredits,
          `${spec.label} ${failedId} credits stripped`,
        ).toBeUndefined();
        expect(row?.resetCreditInput, `${spec.label} ${failedId} null action`).toBeUndefined();
      }

      const okRow = report!.accounts.find((a) => a.id === "hub-diag:ok-windowless");
      expect(okRow?.limits.unavailable, `${spec.label} ok windowless`).toBeUndefined();
      expect(okRow?.limits.resetCredits, `${spec.label} ok windowless credits`).toEqual({
        availableCount: 2,
        nextCreditId: "live-credit-id",
      });
      expect(okRow?.resetCreditInput, `${spec.label} ok windowless action`).toEqual({
        sourceId: UsageLimitSourceId.make("hub-diag"),
        accountId: "ok-windowless",
        creditId: "live-credit-id",
      });
    }
  });

  it("selects readable native fallback redemption owner deterministically across all orders in pool and report", () => {
    const evalNow = Date.parse("2026-09-03T12:00:00.000Z");
    const envA = EnvironmentId.make("env-a");
    const envB = EnvironmentId.make("env-b");
    const baseWindow = {
      id: "five_hour",
      kind: "session" as const,
      label: "Session",
      usedPercent: 30,
      resetsAt: "2026-09-03T15:00:00.000Z",
    };

    const specs = [
      {
        label: "codex",
        driver: ProviderDriverKind.make("codex"),
        idA: ProviderInstanceId.make("codex_a"),
        idM: ProviderInstanceId.make("codex_m"),
        idZ: ProviderInstanceId.make("codex_z"),
      },
      {
        label: "generic ACP",
        driver: ProviderDriverKind.make("acpRegistry"),
        idA: ProviderInstanceId.make("acpRegistry_a"),
        idM: ProviderInstanceId.make("acpRegistry_m"),
        idZ: ProviderInstanceId.make("acpRegistry_z"),
      },
    ] as const;

    const permute3 = <T>(items: readonly [T, T, T]): ReadonlyArray<readonly [T, T, T]> => [
      [items[0], items[1], items[2]],
      [items[0], items[2], items[1]],
      [items[1], items[0], items[2]],
      [items[1], items[2], items[0]],
      [items[2], items[0], items[1]],
      [items[2], items[1], items[0]],
    ];

    for (const spec of specs) {
      const makeNative = (
        instanceId: ProviderInstanceId,
        checkedAt: string,
        usedPercent: number,
        overrides?: Partial<ServerProvider["usageLimits"]>,
        workspaceId?: string,
      ) =>
        provider({
          instanceId,
          driver: spec.driver,
          displayName: String(instanceId),
          auth: {
            status: "authenticated",
            email: "shared@example.com",
            ...(workspaceId !== undefined ? { workspaceId } : {}),
          },
          usageLimits: {
            checkedAt,
            windows: [{ ...baseWindow, usedPercent }],
            ...overrides,
          },
        });

      const noIdHub = decodeUsageLimitSources([
        {
          id: UsageLimitSourceId.make("hub-no-id"),
          kind: "cliproxy" as const,
          label: "Hub No ID",
          checkedAt: "2026-09-03T11:59:00.000Z",
          accounts: [
            {
              id: "acct-shared",
              driver: spec.driver,
              email: "shared@example.com",
              usageLimits: {
                checkedAt: "2026-09-03T11:59:00.000Z",
                windows: [],
                resetCredits: { availableCount: 3 },
              },
            },
          ],
        },
      ]);

      // 1) Three equally fresh readable native siblings: all 6 permutations route fallback through lexical first (idA).
      const equalA = makeNative(spec.idA, "2026-09-03T11:55:00.000Z", 20);
      const equalM = makeNative(spec.idM, "2026-09-03T11:55:00.000Z", 40);
      const equalZ = makeNative(spec.idZ, "2026-09-03T11:55:00.000Z", 60);
      for (const ordered of permute3([equalA, equalM, equalZ])) {
        const poolAccounts = collectLimitAccounts(
          new Map([
            [
              envA,
              {
                entry: { target: { label: "Laptop" } },
                serverConfig: { providers: [...ordered], usageLimitSources: noIdHub },
              },
            ],
          ]),
          evalNow,
        );
        expect(poolAccounts, `${spec.label} equal-time pool`).toHaveLength(1);
        expect(poolAccounts[0]?.limits.resetCredits?.availableCount).toBe(3);
        expect(poolAccounts[0]?.redeem).toEqual({
          environmentId: envA,
          input: { instanceId: spec.idA },
        });
        // Quota winner remains independent of fallback tie-break (first equal-time native).
        expect(poolAccounts[0]?.limits.windows[0]?.usedPercent).toBe(
          ordered[0].usageLimits!.windows[0]!.usedPercent,
        );

        const report = collectProviderUsageLimits(
          ordered[0].instanceId,
          [...ordered],
          noIdHub,
          evalNow,
        );
        expect(report?.accounts, `${spec.label} equal-time report`).toHaveLength(1);
        expect(report?.accounts[0]?.limits.resetCredits?.availableCount).toBe(3);
        expect(report?.accounts[0]?.resetCreditInput).toEqual({ instanceId: spec.idA });
        expect(report?.accounts[0]?.id).toBe(ordered[0].instanceId);
      }

      // 2) Cross-environment tie-break prefers lexical (environmentId, instanceId).
      for (const envOrder of [
        [
          [envA, equalZ],
          [envB, equalA],
        ] as const,
        [
          [envB, equalA],
          [envA, equalZ],
        ] as const,
      ]) {
        const poolAccounts = collectLimitAccounts(
          new Map(
            envOrder.map(([envId, prov], idx) => [
              envId,
              {
                entry: { target: { label: String(envId) } },
                serverConfig: {
                  providers: [prov],
                  usageLimitSources: idx === 0 ? noIdHub : [],
                },
              },
            ]),
          ),
          evalNow,
        );
        expect(poolAccounts).toHaveLength(1);
        expect(poolAccounts[0]?.redeem).toEqual({
          environmentId: envA,
          input: { instanceId: spec.idZ },
        });
      }

      // 3) Fresher native wins fallback over lexically earlier stale native in all orders.
      const fresherZ = makeNative(spec.idZ, "2026-09-03T11:58:00.000Z", 60);
      for (const ordered of permute3([equalA, equalM, fresherZ])) {
        const poolAccounts = collectLimitAccounts(
          new Map([
            [
              envA,
              {
                entry: { target: { label: "Laptop" } },
                serverConfig: { providers: [...ordered], usageLimitSources: noIdHub },
              },
            ],
          ]),
          evalNow,
        );
        expect(poolAccounts[0]?.redeem).toEqual({
          environmentId: envA,
          input: { instanceId: spec.idZ },
        });
        const report = collectProviderUsageLimits(
          ordered[0].instanceId,
          [...ordered],
          noIdHub,
          evalNow,
        );
        expect(report?.accounts[0]?.resetCreditInput).toEqual({ instanceId: spec.idZ });
      }

      // 4) Valid hub target takes precedence over all native fallbacks.
      const hubWithId = decodeUsageLimitSources([
        {
          id: UsageLimitSourceId.make("hub-with-id"),
          kind: "cliproxy" as const,
          label: "Hub With ID",
          checkedAt: "2026-09-03T11:59:00.000Z",
          accounts: [
            {
              id: "acct-shared",
              driver: spec.driver,
              email: "shared@example.com",
              usageLimits: {
                checkedAt: "2026-09-03T11:59:00.000Z",
                windows: [{ ...baseWindow, usedPercent: 50 }],
                resetCredits: { availableCount: 3, nextCreditId: "hub-credit-1" },
              },
            },
          ],
        },
      ]);
      for (const ordered of [
        [equalA, equalZ],
        [equalZ, equalA],
      ]) {
        const poolAccounts = collectLimitAccounts(
          new Map([
            [
              envA,
              {
                entry: { target: { label: "Laptop" } },
                serverConfig: { providers: ordered, usageLimitSources: hubWithId },
              },
            ],
          ]),
          evalNow,
        );
        expect(poolAccounts[0]?.redeem).toEqual({
          environmentId: envA,
          input: {
            sourceId: UsageLimitSourceId.make("hub-with-id"),
            accountId: "acct-shared",
            creditId: "hub-credit-1",
          },
        });
        const report = collectProviderUsageLimits(
          ordered[0]!.instanceId,
          ordered,
          hubWithId,
          evalNow,
        );
        expect(report?.accounts[0]?.resetCreditInput).toEqual({
          sourceId: UsageLimitSourceId.make("hub-with-id"),
          accountId: "acct-shared",
          creditId: "hub-credit-1",
        });
      }

      // 5) Explicit successful native credit evidence precedes no-ID readable native fallback.
      const explicitNativeZ = makeNative(spec.idZ, "2026-09-03T11:54:00.000Z", 60, {
        resetCredits: { availableCount: 1 },
      });
      for (const ordered of permute3([equalA, equalM, explicitNativeZ])) {
        const poolAccounts = collectLimitAccounts(
          new Map([
            [
              envA,
              {
                entry: { target: { label: "Laptop" } },
                serverConfig: { providers: [...ordered], usageLimitSources: noIdHub },
              },
            ],
          ]),
          evalNow,
        );
        expect(poolAccounts[0]?.limits.resetCredits?.availableCount).toBe(3);
        expect(poolAccounts[0]?.redeem).toEqual({
          environmentId: envA,
          input: { instanceId: spec.idZ },
        });
        const report = collectProviderUsageLimits(
          ordered[0].instanceId,
          [...ordered],
          noIdHub,
          evalNow,
        );
        expect(report?.accounts[0]?.resetCreditInput).toEqual({ instanceId: spec.idZ });
      }

      // 6) Explicit zero credit evidence suppresses hub redemption target and reports 0 balance.
      const fresherZeroNative = makeNative(spec.idZ, "2026-09-03T11:59:30.000Z", 60, {
        resetCredits: { availableCount: 0 },
      });
      for (const ordered of [
        [equalA, fresherZeroNative],
        [fresherZeroNative, equalA],
      ]) {
        const poolAccounts = collectLimitAccounts(
          new Map([
            [
              envA,
              {
                entry: { target: { label: "Laptop" } },
                serverConfig: { providers: ordered, usageLimitSources: hubWithId },
              },
            ],
          ]),
          evalNow,
        );
        expect(poolAccounts[0]?.limits.resetCredits?.availableCount).toBe(0);
        expect(poolAccounts[0]?.redeem).toEqual({
          environmentId: envA,
          input: { instanceId: spec.idZ },
        });
        const report = collectProviderUsageLimits(
          ordered[0]!.instanceId,
          ordered,
          hubWithId,
          evalNow,
        );
        expect(report?.accounts[0]?.limits.resetCredits?.availableCount).toBe(0);
        expect(report?.accounts[0]?.resetCreditInput).toEqual({ instanceId: spec.idZ });
      }

      // 7) Failed and empty natives are excluded from readable fallback even when fresher and lexically smallest.
      const failedA = makeNative(spec.idA, "2026-09-03T11:59:30.000Z", 10, {
        unavailable: { reason: "probeFailed", message: "Native failed." },
        windows: [],
      });
      const emptyA = makeNative(spec.idA, "2026-09-03T11:59:30.000Z", 10, {
        windows: [],
      });
      for (const excludedA of [failedA, emptyA]) {
        for (const ordered of permute3([excludedA, equalM, equalZ])) {
          const poolAccounts = collectLimitAccounts(
            new Map([
              [
                envA,
                {
                  entry: { target: { label: "Laptop" } },
                  serverConfig: { providers: [...ordered], usageLimitSources: noIdHub },
                },
              ],
            ]),
            evalNow,
          );
          expect(poolAccounts[0]?.redeem).toEqual({
            environmentId: envA,
            input: { instanceId: spec.idM },
          });
          const report = collectProviderUsageLimits(
            ordered[0].instanceId,
            [...ordered],
            noIdHub,
            evalNow,
          );
          expect(report?.accounts[0]?.resetCreditInput).toEqual({ instanceId: spec.idM });
        }
      }

      // 8) Workspace isolation: native in ws-a never becomes fallback owner for ws-b.
      const wsANative = makeNative(spec.idA, "2026-09-03T11:58:00.000Z", 20, undefined, "ws-a");
      const wsBNative = makeNative(spec.idZ, "2026-09-03T11:55:00.000Z", 60, undefined, "ws-b");
      const wsHub = decodeUsageLimitSources([
        {
          id: UsageLimitSourceId.make("hub-ws"),
          kind: "cliproxy" as const,
          label: "Hub WS",
          checkedAt: "2026-09-03T11:59:00.000Z",
          accounts: [
            {
              id: "acct-ws-a",
              workspaceId: "ws-a",
              driver: spec.driver,
              email: "shared@example.com",
              usageLimits: {
                checkedAt: "2026-09-03T11:59:00.000Z",
                windows: [{ ...baseWindow, usedPercent: 25 }],
                resetCredits: { availableCount: 2 },
              },
            },
            {
              id: "acct-ws-b",
              workspaceId: "ws-b",
              driver: spec.driver,
              email: "shared@example.com",
              usageLimits: {
                checkedAt: "2026-09-03T11:59:00.000Z",
                windows: [{ ...baseWindow, usedPercent: 65 }],
                resetCredits: { availableCount: 4 },
              },
            },
          ],
        },
      ]);
      const wsPool = collectLimitAccounts(
        new Map([
          [
            envA,
            {
              entry: { target: { label: "Laptop" } },
              serverConfig: { providers: [wsBNative, wsANative], usageLimitSources: wsHub },
            },
          ],
        ]),
        evalNow,
      );
      expect(wsPool).toHaveLength(2);
      expect(wsPool.find((a) => a.limits.resetCredits?.availableCount === 2)?.redeem).toEqual({
        environmentId: envA,
        input: { instanceId: spec.idA },
      });
      expect(wsPool.find((a) => a.limits.resetCredits?.availableCount === 4)?.redeem).toEqual({
        environmentId: envA,
        input: { instanceId: spec.idZ },
      });
      const wsReport = collectProviderUsageLimits(
        wsBNative.instanceId,
        [wsBNative, wsANative],
        wsHub,
        evalNow,
      );
      expect(wsReport?.accounts.find((a) => a.id === spec.idA)?.resetCreditInput).toEqual({
        instanceId: spec.idA,
      });
      expect(wsReport?.accounts.find((a) => a.id === spec.idZ)?.resetCreditInput).toEqual({
        instanceId: spec.idZ,
      });
    }
  });

  it("attributes direct and ACP Devin warnings, active stops, aliases, and unmatched diagnostics by driver in both orders", () => {
    const evalNow = Date.parse("2026-09-03T12:00:00.000Z");
    const envA = EnvironmentId.make("env-cross-driver-a");
    const envB = EnvironmentId.make("env-cross-driver-b");
    const directDevinDriver = ProviderDriverKind.make("devin");
    const acpRegistryDriver = ProviderDriverKind.make("acpRegistry");
    const dailyWindow = {
      id: "devin-daily",
      kind: "session" as const,
      label: "Daily",
      usedPercent: 25,
      resetsAt: "2026-09-03T18:00:00.000Z",
    };

    const identityModes = [
      {
        label: "shared email",
        auth: { email: "shared-devin@example.com" },
        sourceIdentity: { email: "shared-devin@example.com" },
        fingerprint: undefined,
      },
      {
        label: "shared fingerprint",
        auth: {},
        sourceIdentity: {},
        fingerprint: "fp-shared-devin-1",
      },
    ] as const;

    for (const mode of identityModes) {
      const makeLimits = (
        checkedAt: string,
        usedPercent: number,
        creditCount: number,
        creditId?: string,
      ) => ({
        checkedAt,
        ...(mode.fingerprint ? { credentialFingerprint: mode.fingerprint } : {}),
        windows: [{ ...dailyWindow, usedPercent }],
        resetCredits:
          creditId !== undefined
            ? { availableCount: creditCount, nextCreditId: creditId }
            : { availableCount: creditCount },
      });

      const directHealthy = provider({
        instanceId: ProviderInstanceId.make("devin-studio"),
        driver: directDevinDriver,
        usageProviderKind: "devin",
        displayName: "Studio",
        auth: { status: "authenticated", ...mode.auth },
        usageLimits: makeLimits("2026-09-03T11:55:00.000Z", 20, 2),
      });
      const acpHealthy = provider({
        instanceId: ProviderInstanceId.make("acp-projects"),
        driver: acpRegistryDriver,
        usageProviderKind: "devin",
        displayName: "Projects",
        auth: { status: "authenticated", ...mode.auth },
        usageLimits: makeLimits("2026-09-03T11:56:00.000Z", 65, 5),
      });
      const directFailedSibling = provider({
        instanceId: ProviderInstanceId.make("devin-studio-fail"),
        driver: directDevinDriver,
        usageProviderKind: "devin",
        displayName: "Studio Fail",
        auth: { status: "authenticated", ...mode.auth },
        usageLimits: {
          checkedAt: "2026-09-03T11:57:00.000Z",
          ...(mode.fingerprint ? { credentialFingerprint: mode.fingerprint } : {}),
          unavailable: { reason: "probeFailed", message: "Studio probe 503." },
          windows: [
            {
              id: DEVIN_RATE_LIMIT_WINDOW_ID,
              kind: "session",
              label: "Rate limit",
              usedPercent: 100,
              resetsAt: "2026-09-03T12:25:00.000Z",
              modelIds: ["swe-studio"],
            },
          ],
        },
      });
      const acpFailedSibling = provider({
        instanceId: ProviderInstanceId.make("acp-projects-fail"),
        driver: acpRegistryDriver,
        usageProviderKind: "devin",
        displayName: "Projects Fail",
        auth: { status: "authenticated", ...mode.auth },
        usageLimits: {
          checkedAt: "2026-09-03T11:58:00.000Z",
          ...(mode.fingerprint ? { credentialFingerprint: mode.fingerprint } : {}),
          unavailable: { reason: "probeFailed", message: "Projects probe 504." },
          windows: [
            {
              id: DEVIN_RATE_LIMIT_WINDOW_ID,
              kind: "session",
              label: "Rate limit",
              usedPercent: 100,
              resetsAt: "2026-09-03T12:40:00.000Z",
              modelIds: ["swe-projects"],
            },
          ],
        },
      });
      const linkedSources = decodeUsageLimitSources([
        {
          id: UsageLimitSourceId.make("hub-cross"),
          kind: "cliproxy" as const,
          label: "Hub Cross",
          checkedAt: "2026-09-03T11:59:00.000Z",
          accounts: [
            {
              id: "shared-acct.json",
              driver: directDevinDriver,
              usageProviderKind: "devin" as const,
              ...mode.sourceIdentity,
              usageLimits: {
                checkedAt: "2026-09-03T11:59:00.000Z",
                ...(mode.fingerprint ? { credentialFingerprint: mode.fingerprint } : {}),
                unavailable: { reason: "probeFailed" as const, message: "Linked direct 503." },
                windows: [],
              },
            },
            {
              id: "shared-acct.json",
              driver: acpRegistryDriver,
              usageProviderKind: "devin" as const,
              ...mode.sourceIdentity,
              usageLimits: {
                checkedAt: "2026-09-03T11:59:00.000Z",
                ...(mode.fingerprint ? { credentialFingerprint: mode.fingerprint } : {}),
                unavailable: { reason: "probeFailed" as const, message: "Linked ACP 504." },
                windows: [],
              },
            },
          ],
        },
      ]);

      // 1) Simultaneous readable + failed sibling + linked failures in both provider orders.
      for (const ordered of [
        [directHealthy, acpHealthy, directFailedSibling, acpFailedSibling],
        [acpHealthy, directHealthy, acpFailedSibling, directFailedSibling],
      ]) {
        const presentations = new Map([
          [
            envA,
            {
              entry: { target: { label: "Laptop" } },
              serverConfig: { providers: ordered, usageLimitSources: linkedSources },
            },
          ],
        ]);
        const accounts = collectLimitAccounts(presentations, evalNow);
        expect(accounts, mode.label).toHaveLength(2);
        const directAcct = accounts.find((a) => a.driver === directDevinDriver)!;
        const acpAcct = accounts.find((a) => a.driver === acpRegistryDriver)!;
        expect(directAcct.redeem).toEqual({
          environmentId: envA,
          input: { instanceId: directHealthy.instanceId },
        });
        expect(acpAcct.redeem).toEqual({
          environmentId: envA,
          input: { instanceId: acpHealthy.instanceId },
        });
        expect(
          directAcct.limits.windows.find((w) => w.id === DEVIN_RATE_LIMIT_WINDOW_ID)?.modelIds,
          mode.label,
        ).toEqual(["swe-studio"]);
        expect(
          acpAcct.limits.windows.find((w) => w.id === DEVIN_RATE_LIMIT_WINDOW_ID)?.modelIds,
          mode.label,
        ).toEqual(["swe-projects"]);
        expect(collectLimitPools(accounts, evalNow), mode.label).toHaveLength(2);

        const identities = collectDevinDisplayIdentities(
          presentations,
          undefined,
          evalNow,
          accounts,
        );
        expect(identities.accountLabels.get(directAcct.key), mode.label).toBe("Studio");
        expect(identities.accountLabels.get(acpAcct.key), mode.label).toBe("Projects");
        expect(identities.notices, mode.label).toContain("Studio: Studio probe 503.");
        expect(identities.notices, mode.label).toContain("Projects: Projects probe 504.");
        expect(identities.notices, mode.label).toContain("Hub Cross · Studio: Linked direct 503.");
        expect(identities.notices, mode.label).toContain("Hub Cross · Projects: Linked ACP 504.");
        expect(identities.notices, mode.label).not.toContain("Projects: Studio probe 503.");
        expect(identities.notices, mode.label).not.toContain("Studio: Projects probe 504.");
      }

      // 2) Single failed ACP sibling with active stop must not attribute warning to direct Studio in either order.
      for (const ordered of [
        [directHealthy, acpHealthy, acpFailedSibling],
        [acpHealthy, directHealthy, acpFailedSibling],
      ]) {
        const presentations = new Map([
          [
            envA,
            {
              entry: { target: { label: "Laptop" } },
              serverConfig: { providers: ordered, usageLimitSources: [] },
            },
          ],
        ]);
        const accounts = collectLimitAccounts(presentations, evalNow);
        const identities = collectDevinDisplayIdentities(
          presentations,
          undefined,
          evalNow,
          accounts,
        );
        expect(identities.notices, mode.label).toEqual(["Projects: Projects probe 504."]);
      }

      // 3) Unmatched diagnostic-only cross-driver linked rows with resolved identity keep both warnings.
      const unmatchedDiagSources = decodeUsageLimitSources([
        {
          id: UsageLimitSourceId.make("hub-unmatched"),
          kind: "cliproxy" as const,
          label: "Hub Unmatched",
          checkedAt: "2026-09-03T11:59:00.000Z",
          accounts: [
            {
              id: "shared-acct.json",
              driver: directDevinDriver,
              usageProviderKind: "devin" as const,
              ...mode.sourceIdentity,
              usageLimits: {
                checkedAt: "2026-09-03T11:59:00.000Z",
                ...(mode.fingerprint ? { credentialFingerprint: mode.fingerprint } : {}),
                unavailable: { reason: "probeFailed" as const, message: "Unmatched direct 503." },
                windows: [],
              },
            },
            {
              id: "shared-acct.json",
              driver: acpRegistryDriver,
              usageProviderKind: "devin" as const,
              ...mode.sourceIdentity,
              usageLimits: {
                checkedAt: "2026-09-03T11:59:00.000Z",
                ...(mode.fingerprint ? { credentialFingerprint: mode.fingerprint } : {}),
                unavailable: { reason: "probeFailed" as const, message: "Unmatched ACP 504." },
                windows: [],
              },
            },
          ],
        },
      ]);
      const unmatchedPres = new Map([
        [
          envA,
          {
            entry: { target: { label: "Laptop" } },
            serverConfig: { providers: [], usageLimitSources: unmatchedDiagSources },
          },
        ],
      ]);
      const unmatchedIdentities = collectDevinDisplayIdentities(
        unmatchedPres,
        undefined,
        evalNow,
        collectLimitAccounts(unmatchedPres, evalNow),
      );
      expect(unmatchedIdentities.notices, mode.label).toHaveLength(2);
      expect(unmatchedIdentities.notices.some((n) => n.endsWith(": Unmatched direct 503."))).toBe(
        true,
      );
      expect(unmatchedIdentities.notices.some((n) => n.endsWith(": Unmatched ACP 504."))).toBe(
        true,
      );

      // 4) One readable linked driver + one unmatched cross-driver linked failure on same account id.
      const mixedLinkedSources = decodeUsageLimitSources([
        {
          id: UsageLimitSourceId.make("hub-mixed"),
          kind: "cliproxy" as const,
          label: "Hub Mixed",
          checkedAt: "2026-09-03T11:59:00.000Z",
          accounts: [
            {
              id: "shared-acct.json",
              driver: directDevinDriver,
              usageProviderKind: "devin" as const,
              ...mode.sourceIdentity,
              usageLimits: makeLimits("2026-09-03T11:58:00.000Z", 30, 1, "credit-mixed"),
            },
            {
              id: "shared-acct.json",
              driver: acpRegistryDriver,
              usageProviderKind: "devin" as const,
              ...mode.sourceIdentity,
              usageLimits: {
                checkedAt: "2026-09-03T11:59:00.000Z",
                ...(mode.fingerprint ? { credentialFingerprint: mode.fingerprint } : {}),
                unavailable: { reason: "probeFailed" as const, message: "Cross-driver ACP 504." },
                windows: [],
              },
            },
          ],
        },
      ]);
      const mixedPres = new Map([
        [
          envB,
          {
            entry: { target: { label: "Server" } },
            serverConfig: { providers: [], usageLimitSources: mixedLinkedSources },
          },
        ],
      ]);
      const mixedAccounts = collectLimitAccounts(mixedPres, evalNow);
      expect(mixedAccounts, mode.label).toHaveLength(1);
      expect(mixedAccounts[0]?.driver, mode.label).toBe(directDevinDriver);
      const mixedIdentities = collectDevinDisplayIdentities(
        mixedPres,
        undefined,
        evalNow,
        mixedAccounts,
      );
      expect(mixedIdentities.notices, mode.label).toEqual([
        "Hub Mixed · Devin: Cross-driver ACP 504.",
      ]);
      if ("email" in mode.auth) {
        expect(mixedIdentities.accountLabels.get(mixedAccounts[0]!.key), mode.label).toBe("SE");
      }
    }

    // 5) Workspace isolation across drivers: same email across distinct workspaces never merges notices.
    const wsDirect = provider({
      instanceId: ProviderInstanceId.make("devin-ws-a"),
      driver: directDevinDriver,
      usageProviderKind: "devin",
      displayName: "Studio A",
      auth: { status: "authenticated", email: "ws@example.com", workspaceId: "ws-a" },
      usageLimits: {
        checkedAt: "2026-09-03T11:55:00.000Z",
        windows: [{ ...dailyWindow, usedPercent: 15 }],
      },
    });
    const wsAcpFail = provider({
      instanceId: ProviderInstanceId.make("acp-ws-b"),
      driver: acpRegistryDriver,
      usageProviderKind: "devin",
      displayName: "Projects B",
      auth: { status: "authenticated", email: "ws@example.com", workspaceId: "ws-b" },
      usageLimits: {
        checkedAt: "2026-09-03T11:56:00.000Z",
        unavailable: { reason: "probeFailed", message: "Workspace B 504." },
        windows: [],
      },
    });
    const wsPres = new Map([
      [
        envA,
        {
          entry: { target: { label: "Laptop" } },
          serverConfig: { providers: [wsDirect, wsAcpFail], usageLimitSources: [] },
        },
      ],
    ]);
    const wsIdentities = collectDevinDisplayIdentities(
      wsPres,
      undefined,
      evalNow,
      collectLimitAccounts(wsPres, evalNow),
    );
    expect(wsIdentities.notices).toEqual(["Projects B: Workspace B 504."]);
  });
});

describe("shared OpenAI billing-target policy", () => {
  const codexId = ProviderInstanceId.make("codex");
  const claudeId = ProviderInstanceId.make("claudeAgent");
  const openAiDefaultId = ProviderInstanceId.make("openai");
  const openAiAccountA = ProviderInstanceId.make("openai-acct-a");
  const openAiAccountB = ProviderInstanceId.make("openai-acct-b");
  const unknownNamedId = ProviderInstanceId.make("custom-unregistered");
  const codexDriver = ProviderDriverKind.make("codex");
  const claudeDriver = ProviderDriverKind.make("claudeAgent");
  const openAiDriver = ProviderDriverKind.make("openai");

  const exhausted = {
    checkedAt: "2026-09-03T11:00:00.000Z",
    windows: [{ ...window, usedPercent: 100 }],
  };

  const codexSnap = provider({
    instanceId: codexId,
    driver: codexDriver,
    models: [
      { slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, isDefault: true, capabilities: null },
    ],
    usageLimits: exhausted,
  });
  const claudeSnap = provider({
    instanceId: claudeId,
    driver: claudeDriver,
    models: [
      {
        slug: "claude-sonnet-4-6",
        name: "Sonnet 4.6",
        isCustom: false,
        isDefault: true,
        capabilities: null,
      },
    ],
  });
  const openAiSnapA = provider({
    instanceId: openAiAccountA,
    driver: openAiDriver,
    models: [
      {
        slug: "gpt-6.2-sol",
        name: "GPT-6.2 Sol",
        isCustom: false,
        isDefault: true,
        capabilities: null,
      },
    ],
  });
  const openAiSnapB = provider({
    instanceId: openAiAccountB,
    driver: openAiDriver,
    models: [
      {
        slug: "gpt-6.2-mini",
        name: "GPT-6.2 Mini",
        isCustom: false,
        isDefault: true,
        capabilities: null,
      },
    ],
  });

  const settingsWithNamed = {
    ...DEFAULT_SERVER_SETTINGS,
    providerInstances: {
      ...DEFAULT_SERVER_SETTINGS.providerInstances,
      [openAiAccountA]: { driver: openAiDriver, enabled: true, config: {} },
      [openAiAccountB]: { driver: openAiDriver, enabled: true, config: {} },
    },
  };

  it("resolves actual driver metadata from snapshots, providerInstances, and default driver IDs", () => {
    expect(resolveProviderBillingDriver(openAiAccountA, { providers: [openAiSnapA] })).toBe(
      openAiDriver,
    );
    expect(resolveProviderBillingDriver(openAiAccountA, { settings: settingsWithNamed })).toBe(
      openAiDriver,
    );
    expect(resolveProviderBillingDriver(openAiDefaultId)).toBe(openAiDriver);
    expect(resolveProviderBillingDriver(unknownNamedId, { providers: [codexSnap] })).toBeNull();
    expect(
      resolveProviderBillingDriver(codexId, {
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            [codexId]: { driver: openAiDriver, enabled: true, config: {} },
          },
        },
      }),
    ).toBe(openAiDriver);
    expect(requiresExplicitBillingSelection(openAiAccountA, { settings: settingsWithNamed })).toBe(
      true,
    );
    expect(canAutomaticallySelectProvider(openAiAccountA, { providers: [openAiSnapA] })).toBe(
      false,
    );
    expect(canAutomaticallySelectProvider(unknownNamedId, { providers: [codexSnap] })).toBe(false);
    expect(canAutomaticallySelectProvider(claudeId, { providers: [claudeSnap] })).toBe(true);
  });

  it("blocks automatic substitution in both directions, across named OpenAI accounts, and on missing metadata", () => {
    const sources = {
      providers: [codexSnap, claudeSnap, openAiSnapA, openAiSnapB],
      settings: settingsWithNamed,
    };
    expect(canAutomaticallySubstituteProvider(codexId, openAiAccountA, sources)).toBe(false);
    expect(canAutomaticallySubstituteProvider(openAiAccountA, claudeId, sources)).toBe(false);
    expect(canAutomaticallySubstituteProvider(openAiAccountA, openAiAccountB, sources)).toBe(false);
    expect(
      canAutomaticallySubstituteProvider(openAiAccountA, claudeId, { settings: settingsWithNamed }),
    ).toBe(false);
    expect(
      canAutomaticallySubstituteProvider(unknownNamedId, claudeId, { providers: [claudeSnap] }),
    ).toBe(false);
    expect(canAutomaticallySubstituteProvider(codexId, claudeId, sources)).toBe(true);
  });

  it("blocks new-thread fallback into, out of, or between native OpenAI accounts while preserving Codex -> Claude", () => {
    const codexSel = { instanceId: codexId, model: "gpt-5.4" };
    const claudeSel = { instanceId: claudeId, model: "claude-sonnet-4-6" };
    const openAiSelA = { instanceId: openAiAccountA, model: "gpt-6.2-sol" };
    const openAiSelB = { instanceId: openAiAccountB, model: "gpt-6.2-mini" };
    const limitedOpenAiA = { ...openAiSnapA, usageLimits: exhausted };

    expect(
      resolveNewThreadModelSelection({
        defaultSelection: codexSel,
        fallbackSelection: openAiSelA,
        providers: [codexSnap, openAiSnapA],
        now,
        settings: settingsWithNamed,
      }),
    ).toEqual({ selection: codexSel, fallback: null });

    expect(
      resolveNewThreadModelSelection({
        defaultSelection: openAiSelA,
        fallbackSelection: claudeSel,
        providers: [limitedOpenAiA, claudeSnap],
        now,
        settings: settingsWithNamed,
      }),
    ).toEqual({ selection: openAiSelA, fallback: null });

    expect(
      resolveNewThreadModelSelection({
        defaultSelection: openAiSelA,
        fallbackSelection: openAiSelB,
        providers: [limitedOpenAiA, openAiSnapB],
        now,
        settings: settingsWithNamed,
      }),
    ).toEqual({ selection: openAiSelA, fallback: null });

    expect(
      resolveNewThreadModelSelection({
        defaultSelection: codexSel,
        fallbackSelection: claudeSel,
        providers: [codexSnap, claudeSnap],
        now,
        settings: settingsWithNamed,
      }).selection,
    ).toEqual(claudeSel);
  });

  it("excludes native OpenAI from usage-limit alternates in both directions even on the same account or when snapshots are missing", () => {
    const codexSel = { instanceId: codexId, model: "gpt-5.4" };
    const openAiSelA = { instanceId: openAiAccountA, model: "gpt-6.2-sol" };
    const openAiSnapAWithSecondModel = {
      ...openAiSnapA,
      models: [
        ...openAiSnapA.models,
        {
          slug: "gpt-6.2-mini",
          name: "GPT-6.2 Mini",
          isCustom: false,
          isDefault: false,
          capabilities: null,
        },
      ],
    };

    expect(
      usageLimitAlternateSelections({
        limitedSelection: openAiSelA,
        roleFallbackSelection: { instanceId: openAiAccountA, model: "gpt-6.2-mini" },
        fallbackSelection: { instanceId: claudeId, model: "claude-sonnet-4-6" },
        providers: [openAiSnapAWithSecondModel, claudeSnap, openAiSnapB],
        now,
        settings: settingsWithNamed,
      }),
    ).toEqual([]);

    expect(
      usageLimitAlternateSelections({
        limitedSelection: openAiSelA,
        fallbackSelection: { instanceId: claudeId, model: "claude-sonnet-4-6" },
        providers: [claudeSnap, openAiSnapB],
        now,
        settings: settingsWithNamed,
      }),
    ).toEqual([]);

    const fromCodex = usageLimitAlternateSelections({
      limitedSelection: codexSel,
      roleFallbackSelection: openAiSelA,
      fallbackSelection: { instanceId: openAiAccountB, model: "gpt-6.2-mini" },
      providers: [codexSnap, openAiSnapA, openAiSnapB, claudeSnap],
      now,
      settings: settingsWithNamed,
    });
    expect(fromCodex.map((entry) => entry.selection.instanceId)).toEqual([claudeId]);
  });

  it("blocks automatic selection and substitution when conflicting metadata includes native OpenAI while keeping verified non-native routing", () => {
    const savedWorkId = ProviderInstanceId.make("saved-work");
    const staleCodexWithOpenAiSnapshot = {
      instanceId: savedWorkId,
      driverKind: codexDriver,
      snapshot: { driver: openAiDriver },
    };
    const staleOpenAiWithCodexSnapshot = {
      instanceId: savedWorkId,
      driverKind: openAiDriver,
      snapshot: { driver: codexDriver },
    };

    expect(
      canAutomaticallySubstituteProvider(codexId, staleCodexWithOpenAiSnapshot, {
        providers: [staleCodexWithOpenAiSnapshot],
      }),
    ).toBe(false);
    expect(
      canAutomaticallySelectProvider(staleCodexWithOpenAiSnapshot, {
        providers: [staleCodexWithOpenAiSnapshot],
      }),
    ).toBe(false);
    expect(
      requiresExplicitBillingSelection(staleCodexWithOpenAiSnapshot, {
        providers: [staleCodexWithOpenAiSnapshot],
      }),
    ).toBe(true);
    expect(canAutomaticallySelectProvider(staleCodexWithOpenAiSnapshot)).toBe(false);

    expect(
      canAutomaticallySubstituteProvider(codexId, staleOpenAiWithCodexSnapshot, {
        providers: [staleOpenAiWithCodexSnapshot],
      }),
    ).toBe(false);
    expect(
      canAutomaticallySubstituteProvider(staleCodexWithOpenAiSnapshot, claudeId, {
        providers: [staleCodexWithOpenAiSnapshot, claudeSnap],
      }),
    ).toBe(false);

    // Stale inline non-OpenAI driver conflicting with OpenAI config also fails closed.
    const configOpenAiSources = {
      providers: [codexSnap],
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: {
          [savedWorkId]: { driver: openAiDriver, enabled: true, config: {} },
          [codexId]: { driver: openAiDriver, enabled: true, config: {} },
        },
      },
    };
    expect(
      canAutomaticallySubstituteProvider(
        claudeId,
        { instanceId: savedWorkId, driver: codexDriver },
        configOpenAiSources,
      ),
    ).toBe(false);
    expect(
      canAutomaticallySelectProvider(
        { instanceId: codexId, driverKind: codexDriver },
        configOpenAiSources,
      ),
    ).toBe(false);

    // Verified non-native mismatch (neither side is OpenAI) remains allowed.
    const nonNativeMismatch = {
      instanceId: savedWorkId,
      driverKind: codexDriver,
      snapshot: { driver: claudeDriver },
    };
    expect(
      resolveProviderBillingDriver(nonNativeMismatch, { providers: [nonNativeMismatch] }),
    ).toBe(claudeDriver);
    expect(
      canAutomaticallySelectProvider(nonNativeMismatch, { providers: [nonNativeMismatch] }),
    ).toBe(true);
    expect(
      canAutomaticallySubstituteProvider(codexId, nonNativeMismatch, {
        providers: [codexSnap, nonNativeMismatch],
      }),
    ).toBe(true);
  });

  it("treats the explicit-billing-required placeholder as native OpenAI in all directions", () => {
    const codexId = ProviderInstanceId.make("codex");
    const placeholder = createExplicitBillingAccountRequiredSelection(null);
    expect(placeholder).toEqual({
      instanceId: EXPLICIT_BILLING_ACCOUNT_REQUIRED_INSTANCE_ID,
      model: "select-model",
    });
    expect(createExplicitBillingAccountRequiredSelection(" gpt-6-luna ")).toEqual({
      instanceId: EXPLICIT_BILLING_ACCOUNT_REQUIRED_INSTANCE_ID,
      model: "gpt-6-luna",
    });
    expect(resolveProviderBillingDriver(placeholder)).toBe("openai");
    expect(requiresExplicitBillingSelection(placeholder)).toBe(true);
    expect(canAutomaticallySelectProvider(placeholder)).toBe(false);
    expect(canAutomaticallySubstituteProvider(placeholder, codexId)).toBe(false);
    expect(canAutomaticallySubstituteProvider(codexId, placeholder)).toBe(false);
  });

  it("governs cross-environment selection carry with strict fail-closed billing metadata checks", () => {
    const envA = EnvironmentId.make("env-a");
    const envB = EnvironmentId.make("env-b");
    const codexId = ProviderInstanceId.make("codex");
    const workId = ProviderInstanceId.make("work");
    const codexSelection = { instanceId: codexId, model: "gpt-5.4" };
    const openAiSelection = { instanceId: workId, model: "gpt-6-luna" };
    const placeholder = createExplicitBillingAccountRequiredSelection("gpt-6-luna");

    const codexSources = {
      providers: [provider({ instanceId: codexId, driver: ProviderDriverKind.make("codex") })],
    };
    const remappedCodexToOpenAiSources = {
      providers: [provider({ instanceId: codexId, driver: ProviderDriverKind.make("openai") })],
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: {
          [codexId]: { driver: ProviderDriverKind.make("openai"), enabled: true, config: {} },
        },
      },
    };
    const conflictingSources = {
      providers: [provider({ instanceId: codexId, driver: ProviderDriverKind.make("codex") })],
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: {
          [codexId]: { driver: ProviderDriverKind.make("claudeAgent"), enabled: true, config: {} },
        },
      },
    };

    // Same-environment reuse of a scoped selection is permitted (including native OpenAI).
    expect(
      canCarryProviderSelectionToEnvironment({
        selection: openAiSelection,
        sourceEnvironmentId: envA,
        destinationEnvironmentId: envA,
      }),
    ).toBe(true);

    // Placeholders never transfer automatically, even on the same environment.
    expect(
      canCarryProviderSelectionToEnvironment({
        selection: placeholder,
        sourceEnvironmentId: envA,
        destinationEnvironmentId: envA,
        billingSourcesForEnvironment: () => codexSources,
      }),
    ).toBe(false);

    // Unknown origin or unknown destination fails closed.
    expect(
      canCarryProviderSelectionToEnvironment({
        selection: codexSelection,
        sourceEnvironmentId: null,
        destinationEnvironmentId: envB,
        billingSourcesForEnvironment: () => codexSources,
      }),
    ).toBe(false);
    expect(
      canCarryProviderSelectionToEnvironment({
        selection: codexSelection,
        sourceEnvironmentId: envA,
        destinationEnvironmentId: null,
        billingSourcesForEnvironment: () => codexSources,
      }),
    ).toBe(false);

    // Cross-environment reuse succeeds when both environments verify the same non-billed driver.
    expect(
      canCarryProviderSelectionToEnvironment({
        selection: codexSelection,
        sourceEnvironmentId: envA,
        destinationEnvironmentId: envB,
        billingSourcesForEnvironment: () => codexSources,
      }),
    ).toBe(true);

    // Missing config on either environment fails closed.
    expect(
      canCarryProviderSelectionToEnvironment({
        selection: codexSelection,
        sourceEnvironmentId: envA,
        destinationEnvironmentId: envB,
        billingSourcesForEnvironment: (id) => (id === envA ? codexSources : undefined),
      }),
    ).toBe(false);

    // Built-in ID remapped to native OpenAI on either source or destination fails closed.
    expect(
      canCarryProviderSelectionToEnvironment({
        selection: codexSelection,
        sourceEnvironmentId: envA,
        destinationEnvironmentId: envB,
        billingSourcesForEnvironment: (id) =>
          id === envA ? codexSources : remappedCodexToOpenAiSources,
      }),
    ).toBe(false);
    expect(
      canCarryProviderSelectionToEnvironment({
        selection: codexSelection,
        sourceEnvironmentId: envA,
        destinationEnvironmentId: envB,
        billingSourcesForEnvironment: (id) =>
          id === envA ? remappedCodexToOpenAiSources : codexSources,
      }),
    ).toBe(false);

    // Conflicting drivers within an environment fail closed.
    expect(
      canCarryProviderSelectionToEnvironment({
        selection: codexSelection,
        sourceEnvironmentId: envA,
        destinationEnvironmentId: envB,
        billingSourcesForEnvironment: (id) => (id === envA ? codexSources : conflictingSources),
      }),
    ).toBe(false);
  });

  it("enforces explicit billing selection for standalone Gemini API alongside OpenAI and Antigravity", () => {
    const geminiDefaultId = ProviderInstanceId.make("gemini");
    const geminiProdId = ProviderInstanceId.make("gemini-prod");
    const geminiStagingId = ProviderInstanceId.make("gemini-staging");
    const openAiId = ProviderInstanceId.make("openai");
    const antigravityId = ProviderInstanceId.make("antigravity");
    const codexId = ProviderInstanceId.make("codex");
    const geminiDriver = ProviderDriverKind.make("gemini");
    const openAiDriver = ProviderDriverKind.make("openai");
    const antigravityDriver = ProviderDriverKind.make("antigravity");
    const codexDriver = ProviderDriverKind.make("codex");
    const envA = EnvironmentId.make("env-a");
    const envB = EnvironmentId.make("env-b");

    const sources = {
      providers: [
        provider({ instanceId: geminiDefaultId, driver: geminiDriver }),
        provider({ instanceId: geminiProdId, driver: geminiDriver }),
        provider({ instanceId: geminiStagingId, driver: geminiDriver }),
        provider({ instanceId: openAiId, driver: openAiDriver }),
        provider({ instanceId: antigravityId, driver: antigravityDriver }),
        provider({ instanceId: codexId, driver: codexDriver }),
      ],
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: {
          [geminiDefaultId]: { driver: geminiDriver, enabled: true, config: {} },
          [geminiProdId]: { driver: geminiDriver, enabled: true, config: {} },
          [geminiStagingId]: { driver: geminiDriver, enabled: true, config: {} },
          [openAiId]: { driver: openAiDriver, enabled: true, config: {} },
          [antigravityId]: { driver: antigravityDriver, enabled: true, config: {} },
          [codexId]: { driver: codexDriver, enabled: true, config: {} },
        },
      },
    };

    expect(isExplicitBillingProviderDriver("gemini")).toBe(true);
    expect(isExplicitBillingProviderDriver("openai")).toBe(true);
    expect(isExplicitBillingProviderDriver("antigravity")).toBe(false);

    expect(resolveProviderBillingDriver(geminiDefaultId)).toBe("gemini");
    expect(resolveProviderBillingDriver(geminiProdId, sources)).toBe("gemini");
    expect(requiresExplicitBillingSelection(geminiDefaultId)).toBe(true);
    expect(requiresExplicitBillingSelection(geminiProdId, sources)).toBe(true);
    expect(canAutomaticallySelectProvider(geminiDefaultId)).toBe(false);
    expect(canAutomaticallySelectProvider(geminiProdId, sources)).toBe(false);
    expect(canAutomaticallySelectProvider(antigravityId, sources)).toBe(true);

    // No automatic substitution into, out of, or between Gemini and OpenAI instances.
    expect(canAutomaticallySubstituteProvider(codexId, geminiDefaultId, sources)).toBe(false);
    expect(canAutomaticallySubstituteProvider(codexId, geminiProdId, sources)).toBe(false);
    expect(canAutomaticallySubstituteProvider(geminiProdId, codexId, sources)).toBe(false);
    expect(canAutomaticallySubstituteProvider(geminiProdId, geminiStagingId, sources)).toBe(false);
    expect(canAutomaticallySubstituteProvider(geminiProdId, openAiId, sources)).toBe(false);
    expect(canAutomaticallySubstituteProvider(openAiId, geminiProdId, sources)).toBe(false);
    expect(canAutomaticallySubstituteProvider(antigravityId, geminiProdId, sources)).toBe(false);
    expect(canAutomaticallySubstituteProvider(codexId, antigravityId, sources)).toBe(true);

    // Cross-environment carry is blocked for Gemini while same-environment reuse is allowed.
    const geminiSelection = { instanceId: geminiProdId, model: "gemini-3.5-flash" };
    expect(
      canCarryProviderSelectionToEnvironment({
        selection: geminiSelection,
        sourceEnvironmentId: envA,
        destinationEnvironmentId: envA,
        billingSourcesForEnvironment: () => sources,
      }),
    ).toBe(true);
    expect(
      canCarryProviderSelectionToEnvironment({
        selection: geminiSelection,
        sourceEnvironmentId: envA,
        destinationEnvironmentId: envB,
        billingSourcesForEnvironment: () => sources,
      }),
    ).toBe(false);

    // Usage-limit fallback and alternates never auto-switch into or out of Gemini.
    const now = Date.parse("2026-06-01T12:00:00Z");
    const exhaustedCodex = provider({
      instanceId: codexId,
      driver: codexDriver,
      models: [
        { slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, isDefault: true, capabilities: null },
      ],
      usageLimits: {
        checkedAt: "2026-06-01T12:00:00Z",
        windows: [
          {
            id: "primary",
            kind: "session",
            label: "Session",
            usedPercent: 100,
            resetsAt: "2026-06-01T15:00:00Z",
          },
        ],
      },
    });
    const readyGemini = provider({
      instanceId: geminiProdId,
      driver: geminiDriver,
      models: [
        {
          slug: "gemini-3.5-flash",
          name: "Gemini 3.5 Flash",
          isCustom: false,
          isDefault: true,
          capabilities: null,
        },
      ],
    });
    const exhaustedGemini = provider({
      instanceId: geminiProdId,
      driver: geminiDriver,
      models: [
        {
          slug: "gemini-3.5-flash",
          name: "Gemini 3.5 Flash",
          isCustom: false,
          isDefault: true,
          capabilities: null,
        },
      ],
      usageLimits: {
        checkedAt: "2026-06-01T12:00:00Z",
        windows: [
          {
            id: "gemini-local-monthly-spend",
            kind: "monthly",
            label: "Local monthly cap",
            usedPercent: 100,
            resetsAt: "2026-07-01T00:00:00Z",
          },
        ],
      },
    });
    const readyAntigravity = provider({
      instanceId: antigravityId,
      driver: antigravityDriver,
      models: [
        {
          slug: "gemini-3.5-pro",
          name: "Gemini 3.5 Pro",
          isCustom: false,
          isDefault: true,
          capabilities: null,
        },
      ],
    });

    const codexToGemini = resolveNewThreadModelSelection({
      defaultSelection: { instanceId: codexId, model: "gpt-5.4" },
      fallbackSelection: geminiSelection,
      providers: [exhaustedCodex, readyGemini],
      now,
      settings: sources.settings,
    });
    expect(codexToGemini.selection).toEqual({ instanceId: codexId, model: "gpt-5.4" });
    expect(codexToGemini.fallback).toBeNull();

    const geminiToAntigravity = resolveNewThreadModelSelection({
      defaultSelection: geminiSelection,
      fallbackSelection: { instanceId: antigravityId, model: "gemini-3.5-pro" },
      providers: [exhaustedGemini, readyAntigravity],
      now,
      settings: sources.settings,
    });
    expect(geminiToAntigravity.selection).toEqual(geminiSelection);
    expect(geminiToAntigravity.fallback).toBeNull();

    const alternatesFromGemini = usageLimitAlternateSelections({
      limitedSelection: geminiSelection,
      fallbackSelection: { instanceId: antigravityId, model: "gemini-3.5-pro" },
      providers: [exhaustedGemini, readyAntigravity],
      now,
      settings: sources.settings,
    });
    expect(alternatesFromGemini).toEqual([]);

    const alternatesFromCodex = usageLimitAlternateSelections({
      limitedSelection: { instanceId: codexId, model: "gpt-5.4" },
      fallbackSelection: geminiSelection,
      providers: [exhaustedCodex, readyGemini, readyAntigravity],
      now,
      settings: sources.settings,
    });
    expect(alternatesFromCodex.map((entry) => entry.selection.instanceId)).toEqual([antigravityId]);
  });
});
