import { RegistryContext } from "@effect/atom-react";
import { minuteTick } from "@egresscode/client-runtime/clock";
import {
  AuthProvidersManageScope,
  EnvironmentId,
  officialAcpRegistryIconUrlForAgentId,
  type ProviderConsumeResetCreditInput,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  UsageLimitSourceId,
  UsageLimitSourceSnapshots,
  UsageLimitsReport,
  type UsageProviderKind,
} from "@egresscode/contracts";
import {
  CHATGPT_USAGE_URL,
  collectProviderUsageLimits,
  DEVIN_RATE_LIMIT_WINDOW_ID,
} from "@egresscode/shared/usageLimits";
import {
  devinComposerSummaries,
  devinReportNoticeSanitizer,
} from "@egresscode/shared/usageLimitsCopy";
import { Atom, AtomRegistry } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { GTProvider } from "gt-react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { act, fakeTimers, render } from "../../../test/render";
import de from "../../i18n/translations/de.json";
import en from "../../i18n/translations/en.json";
import es from "../../i18n/translations/es.json";
import fr from "../../i18n/translations/fr.json";
import ja from "../../i18n/translations/ja.json";
import ko from "../../i18n/translations/ko.json";
import ptBR from "../../i18n/translations/pt-BR.json";
import ru from "../../i18n/translations/ru.json";
import sv from "../../i18n/translations/sv.json";
import zh from "../../i18n/translations/zh.json";
import { WorkspacePageContainer } from "../WorkspacePageContainer";
import { usageLimitsBannerItem } from "../chat/ComposerUsageLimits";
import { useUsageLimitsPanel } from "../chat/useUsageLimitsPanel";
import { ThreadDetailsUsage } from "../chat/ThreadDetailsUsage";
import { ResetCredits, UsageLimitsSection } from "./UsageLimits";
import { UsageLimitsPooled } from "./UsageLimitsPooled";

const { presentationsAtom, resetCreditHarness } = vi.hoisted(() => ({
  presentationsAtom: {} as {
    current?: ReturnType<typeof Atom.make<ReadonlyMap<EnvironmentId, unknown>>>;
  },
  resetCreditHarness: {
    scopesByEnvironment: null as ReadonlyMap<EnvironmentId, ReadonlySet<string>> | null,
    consume: null as ((payload: unknown) => Promise<unknown>) | null,
  },
}));
presentationsAtom.current = Atom.make<ReadonlyMap<EnvironmentId, unknown>>(new Map());

vi.mock(import("../../state/presentation"), () => ({
  environmentPresentations: {
    get presentationsWithProvidersAtom() {
      return presentationsAtom.current!;
    },
  } as never,
}));

vi.mock(import("../../state/session"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useEnvironmentScope: (environmentId, scope) =>
      resetCreditHarness.scopesByEnvironment !== null
        ? environmentId !== null &&
          (resetCreditHarness.scopesByEnvironment.get(environmentId)?.has(scope) ?? false)
        : actual.useEnvironmentScope(environmentId, scope),
    readEnvironmentScope: (environmentId, scope) =>
      resetCreditHarness.scopesByEnvironment !== null
        ? (resetCreditHarness.scopesByEnvironment.get(environmentId)?.has(scope) ?? false)
        : actual.readEnvironmentScope(environmentId, scope),
  };
});

vi.mock(import("../../state/use-atom-command"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useAtomCommand: ((command: unknown, options?: unknown) => {
      if (resetCreditHarness.consume !== null) {
        const handler = resetCreditHarness.consume;
        return (value: unknown) => handler(value);
      }
      return actual.useAtomCommand(command as never, options as never);
    }) as typeof actual.useAtomCommand,
  };
});

const checkedAt = "2026-10-25T16:00:00.000Z";
const devinIconUrl = officialAcpRegistryIconUrlForAgentId("devin") ?? undefined;
const DEVIN_DAILY_WINDOW_ID = "devin-daily";
const DEVIN_WEEKLY_WINDOW_ID = "devin-weekly";

function PanelHarness({
  environmentId = EnvironmentId.make("desk"),
  threadKey = "thread-1",
  panelKey,
  providerInstanceId,
  providers,
  sources,
}: {
  readonly environmentId?: EnvironmentId;
  readonly threadKey?: string;
  readonly panelKey?: string;
  readonly providerInstanceId: ProviderInstanceId;
  readonly providers: readonly ServerProvider[];
  readonly sources: UsageLimitSourceSnapshots;
}) {
  const panel = useUsageLimitsPanel({
    environmentId,
    threadKey,
    panelKey: panelKey ?? `panel:${providerInstanceId}`,
    providerInstanceId,
    providers,
    sources,
  });
  return (
    <div data-testid="panel-harness">
      <button type="button" onClick={() => panel.open()}>
        Open limits
      </button>
      {panel.banner ? (
        <div data-testid="panel-banner" data-banner-id={panel.banner.id}>
          <div data-testid="panel-description">{panel.banner.description}</div>
          <button type="button" onClick={panel.banner.onDismiss}>
            {panel.banner.dismissLabel}
          </button>
          <div data-testid="panel-body">{panel.banner.children}</div>
        </div>
      ) : null}
    </div>
  );
}

function managedChatGpt(instanceId: string, displayName: string): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make("codex"),
    displayName,
    enabled: true,
    installed: true,
    version: "0.164.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt,
      windows: [],
      unavailable: { reason: "unsupported", message: "Track usage in ChatGPT." },
      externalUsage: { label: "ChatGPT usage", url: CHATGPT_USAGE_URL },
    },
  };
}

function managedDevin(options: {
  readonly instanceId?: string;
  readonly displayName?: string;
  readonly email?: string;
  readonly usageProviderKind?: UsageProviderKind;
  readonly iconUrl?: string | undefined;
  readonly windows?: ReadonlyArray<NonNullable<ServerProvider["usageLimits"]>["windows"][number]>;
  readonly unavailable?: NonNullable<ServerProvider["usageLimits"]>["unavailable"];
}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(options.instanceId ?? "acpRegistry_devin"),
    driver: ProviderDriverKind.make("acpRegistry"),
    ...(options.usageProviderKind ? { usageProviderKind: options.usageProviderKind } : {}),
    displayName: options.displayName ?? "Devin",
    ...(options.iconUrl ? { iconUrl: options.iconUrl } : {}),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: options.email ? { status: "authenticated", email: options.email } : { status: "unknown" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt,
      windows: [...(options.windows ?? [])],
      ...(options.unavailable ? { unavailable: options.unavailable } : {}),
    },
  };
}

function managedGenericAcp(options?: {
  readonly instanceId?: string;
  readonly displayName?: string;
  readonly email?: string;
  readonly usageProviderKind?: UsageProviderKind;
  readonly windows?: ReadonlyArray<NonNullable<ServerProvider["usageLimits"]>["windows"][number]>;
  readonly unavailable?: NonNullable<ServerProvider["usageLimits"]>["unavailable"];
}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(options?.instanceId ?? "acpRegistry_custom"),
    driver: ProviderDriverKind.make("acpRegistry"),
    ...(options?.usageProviderKind ? { usageProviderKind: options.usageProviderKind } : {}),
    displayName: options?.displayName ?? "Custom ACP",
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: options?.email
      ? { status: "authenticated", email: options.email }
      : { status: "unknown" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt,
      windows: [
        ...(options?.windows ?? [
          {
            id: "acp-session",
            kind: "session",
            label: "Session",
            usedPercent: 30,
            resetsAt: "2026-10-25T18:00:00.000Z",
          },
        ]),
      ],
      ...(options?.unavailable ? { unavailable: options.unavailable } : {}),
    },
  };
}

const dailyResetsAt = "2026-10-25T20:00:00.000Z";
const weeklyResetsAt = "2026-10-28T16:00:00.000Z";
const rateLimitResetsAt = "2026-10-25T16:10:00.000Z";
const expiredResetsAt = "2026-10-25T15:50:00.000Z";

function devinDailyWindow(usedPercent = 20, resetsAt: string | undefined = dailyResetsAt) {
  return {
    id: DEVIN_DAILY_WINDOW_ID,
    kind: "session" as const,
    label: "Daily",
    usedPercent,
    ...(resetsAt ? { resetsAt } : {}),
    windowDurationMins: 24 * 60,
  };
}

function devinWeeklyWindow(usedPercent = 60, resetsAt: string | undefined = weeklyResetsAt) {
  return {
    id: DEVIN_WEEKLY_WINDOW_ID,
    kind: "weekly" as const,
    label: "Weekly",
    usedPercent,
    ...(resetsAt ? { resetsAt } : {}),
    windowDurationMins: 7 * 24 * 60,
  };
}

function devinRateLimitWindow(options?: {
  readonly usedPercent?: number;
  readonly resetsAt?: string | undefined;
  readonly modelIds?: readonly string[];
}) {
  return {
    id: DEVIN_RATE_LIMIT_WINDOW_ID,
    kind: "session" as const,
    label: "Rate limit",
    usedPercent: options?.usedPercent ?? 100,
    ...(options?.resetsAt !== undefined ? { resetsAt: options.resetsAt } : {}),
    ...(options?.modelIds ? { modelIds: [...options.modelIds] } : {}),
  };
}

describe("UsageLimitsPooled ChatGPT usage card", () => {
  it("names the managed connections it covers", async () => {
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [
              managedChatGpt("chatgpt_work", "ChatGPT Work"),
              managedChatGpt("chatgpt_personal", "ChatGPT Personal"),
            ],
          },
        },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
    );

    await expect
      .element(screen.getByText("ChatGPT Work on Desk, ChatGPT Personal on Desk"))
      .toBeVisible();
    await expect
      .element(screen.getByText("View usage in ChatGPT with your connected account."))
      .toBeVisible();
  });
});

describe("UsageLimitsPooled Devin plan limits and operational status", () => {
  it("renders separate daily and weekly meters with Devin color, distinct resets, genuine zero, and partial readings", async () => {
    using _timers = fakeTimers({ now: Date.parse(checkedAt) });
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [
              managedDevin({
                iconUrl: devinIconUrl,
                windows: [devinDailyWindow(20), devinWeeklyWindow(60)],
              }),
            ],
          },
        },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
    );

    await expect.element(screen.getByRole("heading", { name: "Devin" })).toBeVisible();
    expect(screen.container.textContent).not.toContain("ACP Registry");
    await expect.element(screen.getByText("Daily", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("Weekly", { exact: true })).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: /Devin: 80% left, resets in 4h 0m/i }))
      .toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: /Devin: 40% left, resets in 3d 0h/i }))
      .toBeVisible();
    expect(screen.container.textContent).not.toContain("Rate limit");
    expect(screen.container.textContent).not.toContain("Use reset");
    const fill = screen.container.querySelector('[style*="rgb(49, 124, 255)"]');
    expect(fill).not.toBeNull();

    // Genuine 0% remaining + weekly-only reading stay visible as real meters.
    await screen.rerender(
      <UsageLimitsPooled
        presentations={deskPresentations([
          managedDevin({
            windows: [devinWeeklyWindow(100)],
          }),
        ])}
        now={Date.parse(checkedAt)}
      />,
    );
    await expect.element(screen.getByRole("heading", { name: "Devin" })).toBeVisible();
    await expect.element(screen.getByText("Weekly", { exact: true })).toBeVisible();
    expect(screen.getByText("Daily", { exact: true }).query()).toBeNull();
    await expect
      .element(screen.getByRole("button", { name: /Devin: 0% left, resets in 3d 0h/i }))
      .toBeVisible();
  });

  it("renders active operational status separately from plan meters, deduplicates accounts, preserves per-account notices in mixed pools, redacts private identifiers, expires cached stops, and ignores expired or legacy zero stops", async () => {
    using _timers = fakeTimers({ now: Date.parse(checkedAt) });
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [
              managedDevin({
                email: "dev@example.com",
                windows: [
                  devinDailyWindow(20),
                  devinRateLimitWindow({ resetsAt: rateLimitResetsAt, modelIds: ["swe-2"] }),
                  devinRateLimitWindow({ usedPercent: 0, resetsAt: rateLimitResetsAt }),
                ],
              }),
            ],
          },
        },
      ],
      [
        EnvironmentId.make("laptop"),
        {
          entry: { target: { label: "Laptop" } },
          serverConfig: {
            providers: [
              managedDevin({
                instanceId: "acpRegistry_devin_laptop",
                email: "dev@example.com",
                windows: [
                  devinDailyWindow(20),
                  devinRateLimitWindow({ resetsAt: rateLimitResetsAt, modelIds: ["swe-2"] }),
                ],
              }),
            ],
          },
        },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
    );

    await expect.element(screen.getByRole("heading", { name: "Devin" })).toBeVisible();
    await expect.element(screen.getByText("Daily", { exact: true })).toBeVisible();
    expect(screen.getByRole("button", { name: /% left/ }).elements()).toHaveLength(1);
    await expect.element(screen.getByText("Rate limit", { exact: true })).toBeVisible();
    await expect
      .element(screen.getByText("Requests for swe-2 are blocked until the limit resets."))
      .toBeVisible();
    await expect.element(screen.getByText(/resets in 10m/)).toBeVisible();
    expect(screen.container.textContent).not.toContain("Requests are not currently rate limited.");
    expect(
      screen.container.textContent?.match(
        /Requests for swe-2 are blocked until the limit resets\./g,
      ),
    ).toHaveLength(1);

    // Mixed pool: one account with daily quota, one blocked-only managed account, and linked email-shaped accounts without email metadata.
    const mixedPoolSources: UsageLimitSourceSnapshots = [
      {
        id: UsageLimitSourceId.make("hub"),
        kind: "cliproxy",
        label: "CLI Proxy",
        checkedAt,
        accounts: [
          {
            id: "meter-only@example.com.json",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            usageLimits: {
              checkedAt,
              windows: [devinDailyWindow(30)],
            },
          },
          {
            id: "stop-only@example.com.json",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            usageLimits: {
              checkedAt,
              windows: [devinRateLimitWindow({ resetsAt: rateLimitResetsAt })],
            },
          },
        ],
      },
    ];
    await screen.rerender(
      <UsageLimitsPooled
        presentations={
          new Map([
            [
              EnvironmentId.make("desk"),
              {
                entry: { target: { label: "Desk" } },
                serverConfig: {
                  providers: [
                    managedDevin({
                      instanceId: "acpRegistry_plan",
                      displayName: "Devin Plan",
                      email: "plan@example.com",
                      windows: [devinDailyWindow(20)],
                    }),
                    managedDevin({
                      instanceId: "acpRegistry_blocked",
                      displayName: "Devin Blocked",
                      email: "blocked@example.com",
                      windows: [devinRateLimitWindow({ resetsAt: rateLimitResetsAt })],
                    }),
                  ],
                  usageLimitSources: mixedPoolSources,
                },
              },
            ],
          ])
        }
        now={Date.parse(checkedAt)}
      />,
    );
    await expect.element(screen.getByText("Daily", { exact: true })).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: /Devin Plan: 80% left/i }))
      .toBeVisible();
    await expect.element(screen.getByRole("button", { name: /ME: 70% left/i })).toBeVisible();
    expect(screen.container.textContent?.match(/Plan quota unavailable\./g)).toHaveLength(2);
    expect(
      screen.container.textContent?.match(/Requests are blocked until the limit resets\./g),
    ).toHaveLength(2);
    expect(screen.container.textContent).not.toContain("meter-only@example.com");
    expect(screen.container.textContent).not.toContain("stop-only@example.com");
    expect(screen.getByRole("alert").query()).toBeNull();

    // Advancing past the stop deadline expires cached stops in-place without updating the pool `now` prop.
    await act(() => vi.advanceTimersByTime(10 * 60_000));
    expect(screen.container.textContent).not.toContain(
      "Requests are blocked until the limit resets.",
    );
    expect(screen.container.textContent?.match(/Plan quota unavailable\./g)).toHaveLength(2);
    await expect
      .element(screen.getByRole("button", { name: /Devin Plan: 80% left/i }))
      .toBeVisible();

    // Rate-limit-only account with missing deadline remains blocked without countdown or meters.
    await screen.rerender(
      <UsageLimitsPooled
        presentations={deskPresentations([
          managedDevin({
            windows: [devinRateLimitWindow({ resetsAt: undefined })],
          }),
        ])}
        now={Date.parse(checkedAt)}
      />,
    );
    await expect.element(screen.getByText("Plan quota unavailable.")).toBeVisible();
    await expect
      .element(screen.getByText("Requests are blocked until the limit resets."))
      .toBeVisible();
    expect(screen.getByRole("button", { name: /% left/ }).query()).toBeNull();
    expect(screen.container.textContent).not.toContain("resets in");

    // Windowless Devin managed + source accounts (with/without email metadata, expired/legacy idle) never expose raw IDs or emails.
    const sources: UsageLimitSourceSnapshots = [
      {
        id: UsageLimitSourceId.make("hub"),
        kind: "cliproxy",
        label: "CLI Proxy",
        checkedAt,
        accounts: [
          {
            id: "devin-user@example.com.json",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            email: "devin-user@example.com",
            usageLimits: {
              checkedAt,
              windows: [],
              unavailable: { reason: "unsupported" },
            },
          },
          {
            id: "private-only@example.com.json",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            usageLimits: {
              checkedAt,
              windows: [devinRateLimitWindow({ usedPercent: 0, resetsAt: dailyResetsAt })],
            },
          },
          {
            id: "expired-only@example.com.json",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            usageLimits: {
              checkedAt,
              windows: [devinRateLimitWindow({ resetsAt: expiredResetsAt })],
              unavailable: { reason: "probeFailed", message: "Could not read Devin plan usage." },
            },
          },
        ],
      },
    ];
    await screen.rerender(
      <UsageLimitsPooled
        presentations={
          new Map([
            [
              EnvironmentId.make("desk"),
              {
                entry: { target: { label: "Desk" } },
                serverConfig: {
                  providers: [
                    managedDevin({
                      instanceId: "acpRegistry_local_team",
                      displayName: "Devin Local",
                      usageProviderKind: "devin",
                      windows: [devinRateLimitWindow({ resetsAt: expiredResetsAt })],
                    }),
                    managedDevin({
                      instanceId: "acpRegistry_devin_err",
                      displayName: "Devin Error",
                      usageProviderKind: "devin",
                      windows: [],
                      unavailable: {
                        reason: "probeFailed",
                        message: "Could not read Devin plan usage.",
                      },
                    }),
                    managedGenericAcp({
                      windows: [],
                      unavailable: { reason: "unsupported" },
                    }),
                    managedChatGpt("chatgpt_work", "ChatGPT Work"),
                  ],
                  usageLimitSources: sources,
                },
              },
            ],
          ])
        }
        now={Date.parse(checkedAt)}
      />,
    );
    await expect.element(screen.getByText("Devin Local: Plan quota unavailable.")).toBeVisible();
    await expect
      .element(screen.getByText("Devin Error: Could not read Devin plan usage."))
      .toBeVisible();
    await expect
      .element(screen.getByText("CLI Proxy · Devin (1): Plan quota unavailable."))
      .toBeVisible();
    await expect
      .element(screen.getByText("CLI Proxy · Devin (2): Could not read Devin plan usage."))
      .toBeVisible();
    await expect
      .element(screen.getByText("CLI Proxy · Devin (3): Plan quota unavailable."))
      .toBeVisible();
    expect(screen.container.textContent).not.toContain("devin-user@example.com");
    expect(screen.container.textContent).not.toContain("private-only@example.com");
    expect(screen.container.textContent).not.toContain("expired-only@example.com");
    expect(screen.container.textContent).not.toContain("Custom ACP");
    expect(screen.container.textContent).not.toContain("ChatGPT Work: Track usage in ChatGPT.");
  });
});

type LimitWindow = NonNullable<ServerProvider["usageLimits"]>["windows"][number];

const WINDOW_DURATION_MINS = { session: 300, weekly: 10080, monthly: 43200 } as const;

function limitWindow(
  id: string,
  kind: keyof typeof WINDOW_DURATION_MINS,
  label: string,
  usedPercent: number,
  hoursUntilReset = 3,
): LimitWindow {
  return {
    id,
    kind,
    label,
    usedPercent,
    resetsAt: new Date(Date.parse(checkedAt) + hoursUntilReset * 3_600_000).toISOString(),
    windowDurationMins: WINDOW_DURATION_MINS[kind],
  };
}

function providerWithLimits(
  driver: string,
  instanceId: string,
  displayName: string,
  windows: readonly LimitWindow[],
  extra?: Partial<NonNullable<ServerProvider["usageLimits"]>>,
): ServerProvider {
  return {
    ...managedChatGpt(instanceId, displayName),
    driver: ProviderDriverKind.make(driver),
    auth: { status: "authenticated", email: "dev@example.com" },
    usageLimits: { checkedAt, windows: [...windows], ...extra },
  };
}

function deskPresentations(providers: readonly ServerProvider[]) {
  return new Map([
    [
      EnvironmentId.make("desk"),
      { entry: { target: { label: "Desk" } }, serverConfig: { providers: [...providers] } },
    ],
  ]);
}

async function setViewport(width: number, height: number) {
  const prev = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(width, height);
  return { [Symbol.asyncDispose]: () => page.viewport(prev.width, prev.height) };
}

function fiveProviderPresentations() {
  return deskPresentations([
    providerWithLimits(
      "codex",
      "codex_work",
      "Codex Work",
      [limitWindow("session", "session", "5-hour", 40, 3)],
      { resetCredits: { availableCount: 2 } },
    ),
    providerWithLimits("claudeAgent", "claude_work", "Claude Work", [
      limitWindow("session", "session", "5-hour", 55, 3.5),
      limitWindow("weekly", "weekly", "Weekly", 25, 96),
    ]),
    providerWithLimits("cursor", "cursor_work", "Cursor Work", [
      limitWindow("autoPercentUsed", "monthly", "Cursor Models", 30, 384),
      limitWindow("apiPercentUsed", "monthly", "Other Models", 18, 384),
    ]),
    providerWithLimits("antigravity", "antigravity_work", "Antigravity Work", [
      limitWindow("gemini-5h", "session", "Gemini · 5-hour", 15, 3.25),
      limitWindow("gemini-weekly", "weekly", "Gemini · Weekly", 10, 160),
      limitWindow("3p-5h", "session", "Claude & GPT (shared) · 5-hour", 20, 2.5),
      limitWindow("3p-weekly", "weekly", "Claude & GPT (shared) · Weekly", 35, 120),
    ]),
    managedDevin({
      iconUrl: devinIconUrl,
      windows: [devinDailyWindow(20), devinRateLimitWindow({ resetsAt: rateLimitResetsAt })],
    }),
  ]);
}

function desktopScrollBudget(height: number, presentations: ReturnType<typeof deskPresentations>) {
  return (
    <div
      data-testid="usage-scroll-viewport"
      className="w-[1024px] overflow-y-auto"
      style={{ height }}
    >
      <WorkspacePageContainer width="wide">
        <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />
      </WorkspacePageContainer>
    </div>
  );
}

describe("UsageLimitsPooled desktop dialog density", () => {
  it("fits five providers, ten meters, and the final note in 1280x952 and 1280x900 desktop budgets", async () => {
    await using _viewport = await setViewport(1280, 960);
    using _timers = fakeTimers({ now: Date.parse(checkedAt) });
    const presentations = fiveProviderPresentations();

    // 901px = 1280x952 Usage dialog minus 2px border and 49px header; wide container gives 976px content + 72px padding.
    await using screen = await render(desktopScrollBudget(901, presentations));

    const lastNote = screen.getByText("Requests are blocked until the limit resets.", {
      exact: true,
    });
    await expect.element(lastNote).toBeVisible();

    const meters = screen.getByRole("button", { name: /% left/ }).elements();
    expect(meters).toHaveLength(10);
    const firstLeft = meters[0]!.getBoundingClientRect().left;
    for (const meter of meters) {
      const rect = meter.getBoundingClientRect();
      expect(rect.height).toBeGreaterThanOrEqual(24);
      expect(rect.left).toBeCloseTo(firstLeft, 0);
    }
    expect(screen.getByRole("button", { name: /Segment 1/ }).query()).toBeNull();
    expect(getComputedStyle(screen.container.querySelector("section")!.parentElement!).rowGap).toBe(
      "12px",
    );

    const scrollViewport = screen.getByTestId("usage-scroll-viewport").element();
    expect(scrollViewport.scrollTop).toBe(0);
    expect(scrollViewport.scrollWidth).toBeLessThanOrEqual(scrollViewport.clientWidth);
    expect(scrollViewport.scrollHeight).toBeLessThanOrEqual(scrollViewport.clientHeight);
    expect(lastNote.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(
      scrollViewport.getBoundingClientRect().bottom,
    );

    const devinMeter = screen.getByRole("button", { name: /Devin: 80% left/i });
    (devinMeter.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    const details = page.getByRole("dialog");
    await expect.element(details.getByText("Devin", { exact: true })).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(details).not.toBeInTheDocument();

    // 769px = 1280x900 desktop window minus 80px modal inset, 2px border, and 49px header.
    await screen.rerender(desktopScrollBudget(769, presentations));
    const compactViewport = screen.getByTestId("usage-scroll-viewport").element();
    expect(compactViewport.scrollWidth).toBeLessThanOrEqual(compactViewport.clientWidth);
    expect(compactViewport.scrollHeight).toBeLessThanOrEqual(compactViewport.clientHeight);
  });

  it("wraps unbroken labels without overlapping percentages and aligns no-label rows at desktop width", async () => {
    await using _viewport = await setViewport(1280, 960);
    const unbrokenLabel = "SupercalifragilisticexpialidociousX";
    const presentations = deskPresentations([
      providerWithLimits("codex", "codex_long", "Codex Long", [
        limitWindow("session", "session", unbrokenLabel, 40, 3),
      ]),
      providerWithLimits("cursor", "cursor_total", "Cursor Total", [
        limitWindow("totalPercentUsed", "monthly", "Overall", 25, 384),
      ]),
    ]);

    await using screen = await render(desktopScrollBudget(901, presentations));

    const labelEl = screen.getByText(unbrokenLabel, { exact: true }).element();
    const codexPctRect = screen
      .getByText("60%", { exact: true })
      .first()
      .element()
      .getBoundingClientRect();
    const cursorPctRect = screen
      .getByText("75%", { exact: true })
      .first()
      .element()
      .getBoundingClientRect();
    const labelRect = labelEl.getBoundingClientRect();

    expect(labelRect.height).toBeGreaterThan(
      Number.parseFloat(getComputedStyle(labelEl).lineHeight),
    );
    expect(labelRect.right).toBeLessThanOrEqual(codexPctRect.left);
    expect(cursorPctRect.right).toBeCloseTo(codexPctRect.right, 0);
  });

  it("keeps narrow layouts free of horizontal overflow with numbered legends", async () => {
    await using _viewport = await setViewport(390, 844);
    await using screen = await render(
      <div
        data-testid="narrow-scroll-viewport"
        className="h-[760px] w-full overflow-y-auto px-4 py-4"
      >
        <UsageLimitsPooled
          presentations={fiveProviderPresentations()}
          now={Date.parse(checkedAt)}
        />
      </div>,
    );

    await expect
      .element(screen.getByRole("button", { name: /Segment 1.*Codex Work.*60%/i }))
      .toBeVisible();
    expect(getComputedStyle(screen.container.querySelector("section")!.parentElement!).rowGap).toBe(
      "20px",
    );
    const scrollViewport = screen.getByTestId("narrow-scroll-viewport").element();
    expect(scrollViewport.scrollWidth).toBeLessThanOrEqual(scrollViewport.clientWidth);
    expect(scrollViewport.scrollHeight).toBeGreaterThan(scrollViewport.clientHeight);
  });
});

describe("UsageLimitsPooled narrow legend", () => {
  it("fits a labeled single-account card within 126px without hiding the legend", async () => {
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(390, 844);
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
    };
    const provider: ServerProvider = {
      ...managedChatGpt("codex_work", "Work"),
      usageLimits: {
        checkedAt,
        windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 20 }],
      },
    };
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: { providers: [provider] },
        },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
    );

    await expect.element(screen.getByText("Session", { exact: true })).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: /Segment 1.*Work.*80%/ }))
      .toBeVisible();
    const card = screen.container.querySelector("section > div")!;
    expect(card.getBoundingClientRect().height).toBeLessThanOrEqual(126);
  });

  it("packs sparse reporting accounts side by side and opens their details", async () => {
    const providers = [1, 2, 3, 4].map((index): ServerProvider => ({
      ...managedChatGpt(`codex_${index}`, `Account ${index}`),
      usageLimits: {
        checkedAt,
        windows: [
          { id: "session", kind: "session", label: "Session", usedPercent: 0 },
          ...(index === 2 || index === 4
            ? [{ id: "weekly", kind: "weekly" as const, label: "Weekly", usedPercent: index * 10 }]
            : []),
        ],
      },
    }));
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: { providers },
        },
      ],
    ]);
    const container = document.createElement("div");
    container.style.width = "360px";
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
      { container },
    );

    const second = screen.getByRole("button", { name: /Segment 2.*Account 2.*80%/ });
    const fourth = screen.getByRole("button", { name: /Segment 4.*Account 4.*60%/ });
    await expect.element(second).toBeVisible();
    await expect.element(fourth).toBeVisible();
    const secondRect = second.element().getBoundingClientRect();
    const fourthRect = fourth.element().getBoundingClientRect();
    expect(secondRect.top).toBeCloseTo(fourthRect.top, 0);
    expect(secondRect.right).toBeLessThanOrEqual(fourthRect.left);

    const details = page.getByRole("dialog");
    await second.click();
    await expect.element(details.getByText("Account 2", { exact: true })).toBeVisible();
    await expect.element(details.getByText("80%", { exact: true })).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(details).not.toBeInTheDocument();
    await fourth.click();
    await expect.element(details.getByText("Account 4", { exact: true })).toBeVisible();
    await expect.element(details.getByText("60%", { exact: true })).toBeVisible();
  });
});

describe("ComposerUsageLimits Devin banner", () => {
  it("labels renamed local and source-only Devin without ACP Registry, redacts source emails independently, expires cached stops, and renders plan meters separately from scoped operational status", async () => {
    using _timers = fakeTimers({ now: Date.parse(checkedAt) });
    const planAndScopedStopReport: UsageLimitsReport = {
      createdAt: checkedAt,
      accounts: [
        {
          id: "acpRegistry_local_team",
          driver: ProviderDriverKind.make("acpRegistry"),
          usageProviderKind: "devin",
          label: "Devin Local [acpRegistry_local_team]",
          instanceId: ProviderInstanceId.make("acpRegistry_local_team"),
          displayName: "Devin Local",
          limits: {
            checkedAt,
            windows: [
              devinDailyWindow(20),
              devinWeeklyWindow(60),
              devinRateLimitWindow({ resetsAt: rateLimitResetsAt, modelIds: ["swe-2"] }),
              devinRateLimitWindow({ usedPercent: 0, resetsAt: rateLimitResetsAt }),
            ],
          },
        },
      ],
      notices: [],
    };
    const item = usageLimitsBannerItem(
      "usage-limits:devin-plan",
      planAndScopedStopReport,
      EnvironmentId.make("desk"),
      () => {},
    );
    await using screen = await render(
      <div>
        <div data-testid="description">{item.description}</div>
        <div>{item.children}</div>
      </div>,
    );

    await expect
      .element(screen.getByTestId("description"))
      .toHaveTextContent("Devin · Devin Local");
    expect(screen.container.textContent).not.toContain("ACP Registry");
    await expect.element(screen.getByText("Daily", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("80% left")).toBeVisible();
    await expect.element(screen.getByText("resets in 4h 0m")).toBeVisible();
    await expect.element(screen.getByText("Weekly", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("40% left")).toBeVisible();
    await expect.element(screen.getByText("resets in 3d 0h")).toBeVisible();
    await expect.element(screen.getByText("Rate limit", { exact: true })).toBeVisible();
    await expect
      .element(screen.getByText("Requests for swe-2 are blocked until the limit resets."))
      .toBeVisible();
    await expect.element(screen.getByText(/resets in 10m/)).toBeVisible();
    expect(screen.container.textContent).not.toMatch(/\b0% left/);
    expect(screen.container.textContent).not.toContain("Use reset");

    // Advancing past the stop deadline expires the stop in the open cached report without changing createdAt.
    await act(() => vi.advanceTimersByTime(10 * 60_000));
    expect(screen.container.textContent).not.toContain(
      "Requests for swe-2 are blocked until the limit resets.",
    );
    await expect.element(screen.getByText("80% left")).toBeVisible();
    await expect.element(screen.getByText("40% left")).toBeVisible();

    // Source-only Devin without instanceId keeps Devin visible alongside source label.
    const sourceOnlyPlainItem = usageLimitsBannerItem(
      "usage-limits:devin-source-plain",
      {
        createdAt: checkedAt,
        accounts: [
          {
            id: "hub:devin-work.json",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            label: "CLI Proxy · Work",
            limits: {
              checkedAt,
              windows: [devinDailyWindow(20)],
            },
          },
        ],
        notices: [],
      },
      EnvironmentId.make("desk"),
      () => {},
    );
    await screen.rerender(
      <div>
        <div data-testid="description">{sourceOnlyPlainItem.description}</div>
        <div>{sourceOnlyPlainItem.children}</div>
      </div>,
    );
    await expect
      .element(screen.getByTestId("description"))
      .toHaveTextContent("Devin · CLI Proxy · Work");

    // Source-only Devin with email-shaped label keeps Devin visible outside the redacted toggle.
    const sourceOnlyEmailItem = usageLimitsBannerItem(
      "usage-limits:devin-source-email",
      {
        createdAt: checkedAt,
        accounts: [
          {
            id: "hub:devin-user@example.com.json",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            label: "CLI Proxy · devin-user@example.com",
            limits: {
              checkedAt,
              windows: [devinDailyWindow(20)],
            },
          },
        ],
        notices: [],
      },
      EnvironmentId.make("desk"),
      () => {},
    );
    await screen.rerender(
      <div>
        <div data-testid="description">{sourceOnlyEmailItem.description}</div>
        <div>{sourceOnlyEmailItem.children}</div>
      </div>,
    );
    const description = screen.getByTestId("description");
    await expect.element(description).toBeVisible();
    expect(description.element().textContent).toMatch(/^Devin · /);
    expect(description.element().textContent).not.toContain("devin-user@example.com");
    const toggle = description.getByRole("button", { name: "Toggle account label visibility" });
    await expect.element(toggle).toBeVisible();
    expect(toggle.element().textContent).not.toContain("Devin");

    // Windowless Devin with active stop shows unavailable quota alongside operational status.
    const unavailableWithStop: UsageLimitsReport = {
      createdAt: checkedAt,
      accounts: [
        {
          id: "acpRegistry_local_only",
          driver: ProviderDriverKind.make("acpRegistry"),
          usageProviderKind: "devin",
          label: "Devin [acpRegistry_local_only]",
          instanceId: ProviderInstanceId.make("acpRegistry_local_only"),
          displayName: "Devin",
          limits: {
            checkedAt,
            windows: [devinRateLimitWindow({ resetsAt: dailyResetsAt })],
          },
        },
      ],
      notices: [],
    };
    const unavailableItem = usageLimitsBannerItem(
      "usage-limits:devin-unavailable",
      unavailableWithStop,
      EnvironmentId.make("desk"),
      () => {},
    );
    await screen.rerender(
      <div>
        <div data-testid="description">{unavailableItem.description}</div>
        <div>{unavailableItem.children}</div>
      </div>,
    );

    await expect.element(screen.getByTestId("description")).toHaveTextContent("Devin");
    expect(screen.container.textContent).not.toContain("ACP Registry");
    await expect.element(screen.getByText("Plan quota unavailable.")).toBeVisible();
    await expect
      .element(screen.getByText("Requests are blocked until the limit resets."))
      .toBeVisible();
    expect(screen.container.textContent).not.toContain("0% left");
  });
});

describe("UsageLimitsSection Devin vs generic ACP provider filtering", () => {
  it("filters managed, linked source, and legacy accounts in both directions, keeps same-email accounts separate, and supports keyboard details", async () => {
    using _timers = fakeTimers({ now: Date.parse(checkedAt) });
    const deskId = EnvironmentId.make("desk");
    const laptopId = EnvironmentId.make("laptop");
    const registry = AtomRegistry.make();
    const sources: UsageLimitSourceSnapshots = [
      {
        id: UsageLimitSourceId.make("hub"),
        kind: "cliproxy",
        label: "CLI Proxy",
        checkedAt,
        accounts: [
          {
            id: "devin-hub.json",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            email: "hub@example.com",
            usageLimits: {
              checkedAt,
              windows: [devinDailyWindow(30)],
            },
          },
          {
            id: "legacy-devin-hub.json",
            driver: ProviderDriverKind.make("acpRegistry"),
            email: "legacy@example.com",
            usageLimits: {
              checkedAt,
              windows: [devinDailyWindow(40)],
            },
          },
          {
            id: "generic-hub.json",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "acpRegistry",
            email: "hub@example.com",
            usageLimits: {
              checkedAt,
              windows: [
                {
                  id: "acp-session",
                  kind: "session",
                  label: "Session",
                  usedPercent: 45,
                  resetsAt: dailyResetsAt,
                },
              ],
            },
          },
        ],
      },
    ];
    registry.set(
      presentationsAtom.current!,
      new Map([
        [
          deskId,
          {
            entry: { target: { label: "Desk" } },
            serverConfig: {
              providers: [
                managedGenericAcp({
                  displayName: "Custom ACP",
                  email: "shared@example.com",
                  usageProviderKind: "acpRegistry",
                }),
                managedDevin({
                  instanceId: "acpRegistry_local_team",
                  displayName: "Devin Local",
                  email: "shared@example.com",
                  usageProviderKind: "devin",
                  windows: [devinDailyWindow(20), devinWeeklyWindow(60)],
                }),
                managedDevin({
                  instanceId: "acpRegistry_devin",
                  displayName: "Legacy Devin",
                  email: "legacy-local@example.com",
                  windows: [devinDailyWindow(10)],
                }),
              ],
              usageLimitSources: sources,
            },
          },
        ],
        [
          laptopId,
          {
            entry: { target: { label: "Laptop" } },
            serverConfig: {
              providers: [
                managedDevin({
                  instanceId: "acpRegistry_laptop_devin",
                  displayName: "Devin Laptop",
                  usageProviderKind: "devin",
                  windows: [],
                  unavailable: { reason: "unsupported" },
                }),
              ],
            },
          },
        ],
      ]),
    );

    const view = (
      hiddenProviders: ReadonlySet<UsageProviderKind>,
      selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null = null,
    ) => (
      <RegistryContext.Provider value={registry}>
        <UsageLimitsSection
          selectedEnvironmentIds={selectedEnvironmentIds}
          hiddenProviders={hiddenProviders}
          now={Date.parse(checkedAt)}
        />
      </RegistryContext.Provider>
    );

    // 1. Devin-only (hide generic ACP Registry): keeps Devin managed, explicit & legacy source meters, and windowless notice; excludes generic ACP managed & source.
    await using screen = await render(view(new Set(["acpRegistry"])));
    await expect.element(screen.getByRole("heading", { name: "Devin" })).toBeVisible();
    expect(screen.getByRole("heading", { name: "ACP Registry" }).query()).toBeNull();
    await expect.element(screen.getByText("Daily", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("Weekly", { exact: true })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: /HE: 70% left/i })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: /LE: 60% left/i })).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: /Legacy Devin: 90% left/i }))
      .toBeVisible();
    expect(screen.getByRole("button", { name: /HE: 55% left/i }).query()).toBeNull();
    await expect
      .element(screen.getByText("Laptop · Devin Laptop: Plan quota unavailable."))
      .toBeVisible();
    expect(screen.container.textContent).not.toContain("Custom ACP");

    // 2. Generic ACP-only (hide Devin): keeps generic ACP managed & linked source; excludes explicit & legacy Devin including windowless notice.
    await screen.rerender(view(new Set(["devin"])));
    await expect.element(screen.getByRole("heading", { name: "ACP Registry" })).toBeVisible();
    expect(screen.getByRole("heading", { name: "Devin" }).query()).toBeNull();
    await expect.element(screen.getByText("Session", { exact: true })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: /HE: 55% left/i })).toBeVisible();
    expect(screen.getByRole("button", { name: /HE: 70% left/i }).query()).toBeNull();
    expect(screen.getByRole("button", { name: /LE: 60% left/i }).query()).toBeNull();
    expect(screen.container.textContent).not.toContain("Devin Local");
    expect(screen.container.textContent).not.toContain("Legacy Devin");
    expect(screen.container.textContent).not.toContain("Plan quota unavailable.");

    // 3. Both selected: separate pools, same-email accounts stay distinct, keyboard opens managed & linked Via source details.
    await screen.rerender(view(new Set(), new Set([deskId])));
    await expect.element(screen.getByRole("heading", { name: "ACP Registry" })).toBeVisible();
    await expect.element(screen.getByRole("heading", { name: "Devin" })).toBeVisible();
    expect(screen.container.textContent).not.toContain("Devin Laptop");

    const devinMeter = screen.getByRole("button", { name: /Devin Local: 80% left/i });
    (devinMeter.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    const details = page.getByRole("dialog");
    await expect.element(details.getByText("Devin Local", { exact: true })).toBeVisible();
    await expect.element(details.getByText("80%", { exact: true })).toBeVisible();
    // Focusing the redacted email inside the popover opens its tooltip, so Escape closes the tooltip then the popover.
    await userEvent.keyboard("{Escape}{Escape}");
    await expect.element(details).not.toBeInTheDocument();

    const linkedDevinMeter = screen.getByRole("button", { name: /HE: 70% left/i });
    (linkedDevinMeter.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(details.getByText("Via", { exact: true })).toBeVisible();
    await expect.element(details.getByText("CLI Proxy", { exact: true })).toBeVisible();
    await expect.element(details.getByText("70%", { exact: true })).toBeVisible();
    await userEvent.keyboard("{Escape}{Escape}");
    await expect.element(details).not.toBeInTheDocument();

    // 4. Neither selected: empty state.
    await screen.rerender(view(new Set(["devin", "acpRegistry"]), new Set([deskId])));
    await expect
      .element(
        screen.getByText("No provider on the selected environments reports subscription limits."),
      )
      .toBeVisible();
  });
});

describe("ThreadDetailsUsage Devin presentation", () => {
  it("renders localized daily/weekly rows, genuine zero, separate scoped operational status, expires cached stops, and omits stale reset tooltips across providers", async () => {
    using _timers = fakeTimers({ now: Date.parse(checkedAt) });
    const devinProvider = managedDevin({
      instanceId: "acpRegistry_local_team",
      displayName: "Devin Local",
      usageProviderKind: "devin",
      windows: [
        devinDailyWindow(100),
        devinWeeklyWindow(60),
        devinRateLimitWindow({ resetsAt: rateLimitResetsAt, modelIds: ["swe-2"] }),
        devinRateLimitWindow({ usedPercent: 0, resetsAt: rateLimitResetsAt }),
      ],
    });
    await using screen = await render(
      <ThreadDetailsUsage
        providerInstanceId={devinProvider.instanceId}
        providers={[devinProvider]}
        sources={[]}
      />,
    );

    await expect.element(screen.getByText("Daily", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("0%", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("Weekly", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("40%", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("Rate limit", { exact: true })).toBeVisible();
    const statusLink = screen.getByRole("link", {
      name: /Rate limit: Requests for swe-2 are blocked until the limit resets\..*resets in 10m/i,
    });
    await expect.element(statusLink).toBeVisible();

    // Advancing past the stop deadline clears the expired stop while keeping Daily and Weekly percentages.
    await act(() => vi.advanceTimersByTime(10 * 60_000));
    expect(screen.getByText("Rate limit", { exact: true }).query()).toBeNull();
    await expect.element(screen.getByText("0%", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("40%", { exact: true })).toBeVisible();

    // Past resets omit stale absolute reset text & "resets now" on both non-Devin and Devin windows while retaining percentages.
    const staleGeneric = managedGenericAcp({
      windows: [
        {
          id: "acp-session",
          kind: "session",
          label: "Session",
          usedPercent: 30,
          resetsAt: expiredResetsAt,
        },
        {
          id: "acp-weekly",
          kind: "weekly",
          label: "Weekly",
          usedPercent: 40,
          resetsAt: weeklyResetsAt,
        },
      ],
    });
    await screen.rerender(
      <ThreadDetailsUsage
        providerInstanceId={staleGeneric.instanceId}
        providers={[staleGeneric]}
        sources={[]}
      />,
    );
    const staleSessionLink = screen.getByRole("link", { name: "Session: 70% left" });
    await expect.element(staleSessionLink).toBeVisible();
    (staleSessionLink.element() as HTMLElement).focus();
    const staleTooltip = page.getByText("Session: 70% left");
    await expect.element(staleTooltip).toBeVisible();
    const staleTooltipText = staleTooltip.element().parentElement?.textContent ?? "";
    expect(staleTooltipText).not.toContain("Resets");
    expect(staleTooltipText).not.toContain("resets now");
    await userEvent.keyboard("{Escape}");

    const futureWeeklyLink = screen.getByRole("link", { name: "Weekly: 60% left" });
    (futureWeeklyLink.element() as HTMLElement).focus();
    const futureTooltip = page.getByText("Weekly: 60% left");
    await expect.element(futureTooltip).toBeVisible();
    expect(futureTooltip.element().parentElement?.textContent ?? "").toContain("Resets");
    await userEvent.keyboard("{Escape}");

    const staleDevin = managedDevin({
      instanceId: "acpRegistry_stale_devin",
      displayName: "Devin Stale",
      usageProviderKind: "devin",
      windows: [devinDailyWindow(25, expiredResetsAt)],
    });
    await screen.rerender(
      <ThreadDetailsUsage
        providerInstanceId={staleDevin.instanceId}
        providers={[staleDevin]}
        sources={[]}
      />,
    );
    const staleDevinLink = screen.getByRole("link", { name: "Daily: 75% left" });
    await expect.element(staleDevinLink).toBeVisible();
    (staleDevinLink.element() as HTMLElement).focus();
    const staleDevinTooltip = page.getByText("Daily: 75% left");
    await expect.element(staleDevinTooltip).toBeVisible();
    const staleDevinTooltipText = staleDevinTooltip.element().parentElement?.textContent ?? "";
    expect(staleDevinTooltipText).not.toContain("Resets");
    expect(staleDevinTooltipText).not.toContain("resets now");
    await userEvent.keyboard("{Escape}");

    // Windowless Devin fallback renders unavailable row alongside active stop.
    const windowlessDevin = managedDevin({
      instanceId: "acpRegistry_local_empty",
      displayName: "Devin Empty",
      usageProviderKind: "devin",
      windows: [devinRateLimitWindow({ resetsAt: undefined })],
    });
    await screen.rerender(
      <ThreadDetailsUsage
        providerInstanceId={windowlessDevin.instanceId}
        providers={[windowlessDevin]}
        sources={[]}
      />,
    );
    await expect
      .element(screen.getByRole("link", { name: /Limits: Plan quota unavailable\./i }))
      .toBeVisible();
    await expect
      .element(
        screen.getByRole("link", {
          name: /Rate limit: Requests are blocked until the limit resets\./i,
        }),
      )
      .toBeVisible();
  });
});

describe("Devin privacy, stale-reset expiry, and French localization regressions", () => {
  it("disambiguates colliding Devin notices, masks emails and opaque IDs across pooled, details, and composer, and drops stale duplicate placeholders beside usable siblings", async () => {
    using _timers = fakeTimers({ now: Date.parse(checkedAt) });
    const sources: UsageLimitSourceSnapshots = [
      {
        id: UsageLimitSourceId.make("hub"),
        kind: "cliproxy",
        label: "proxy@example.com",
        checkedAt,
        accounts: [
          {
            id: "acct-secret-42.json",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            usageLimits: { checkedAt, windows: [devinDailyWindow(30)] },
          },
          {
            id: "same-linked.json",
            workspaceId: "ws-alpha",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            usageLimits: { checkedAt, windows: [], unavailable: { reason: "unsupported" } },
          },
          {
            id: "same-linked.json",
            workspaceId: "ws-beta",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            usageLimits: {
              checkedAt,
              windows: [],
              unavailable: { reason: "probeFailed", message: "Beta probe failed." },
            },
          },
          {
            id: "stale-sibling.json",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            email: "live@example.com",
            usageLimits: {
              checkedAt,
              windows: [devinRateLimitWindow({ resetsAt: expiredResetsAt })],
            },
          },
        ],
      },
    ];
    const presentations = new Map([
      [
        EnvironmentId.make("env-a"),
        {
          entry: { target: { label: "owner@example.com" } },
          serverConfig: {
            providers: [
              managedDevin({
                instanceId: "acpRegistry_live",
                displayName: "Devin Live",
                email: "live@example.com",
                usageProviderKind: "devin",
                windows: [devinDailyWindow(20)],
              }),
              managedDevin({
                instanceId: "acpRegistry_alias_1",
                displayName: "alice@acme.com",
                usageProviderKind: "devin",
                windows: [],
                unavailable: { reason: "unsupported" },
              }),
              managedDevin({
                instanceId: "acpRegistry_alias_2",
                displayName: "alex@alpha.com",
                usageProviderKind: "devin",
                windows: [],
                unavailable: { reason: "unsupported" },
              }),
            ],
            usageLimitSources: sources,
          },
        },
      ],
      [
        EnvironmentId.make("env-b"),
        {
          entry: { target: { label: "Laptop" } },
          serverConfig: {
            providers: [
              managedDevin({
                instanceId: "acpRegistry_email_single",
                displayName: "private@example.com",
                usageProviderKind: "devin",
                windows: [],
                unavailable: { reason: "probeFailed", message: "Could not reach Devin." },
              }),
            ],
          },
        },
      ],
    ]);

    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
    );

    const text = screen.container.textContent ?? "";
    expect(text).not.toContain("acct-secret-42");
    expect(text).not.toContain("owner@example.com");
    expect(text).not.toContain("proxy@example.com");
    expect(text).not.toContain("alice@acme.com");
    expect(text).not.toContain("alex@alpha.com");
    expect(text).not.toContain("private@example.com");
    expect(text).not.toContain("live@example.com");

    await expect.element(screen.getByText("OE · AA (1): Plan quota unavailable.")).toBeVisible();
    await expect.element(screen.getByText("OE · AA (2): Plan quota unavailable.")).toBeVisible();
    await expect.element(screen.getByText("Laptop · PE: Could not reach Devin.")).toBeVisible();
    await expect
      .element(screen.getByText("OE · PE · Devin (1): Plan quota unavailable."))
      .toBeVisible();
    await expect.element(screen.getByText("OE · PE · Devin (2): Beta probe failed.")).toBeVisible();
    expect(text).not.toContain("OE · PE · Devin (3)");

    // Linked opaque Devin segment falls back to Devin and masks email-shaped Via source in popover.
    const opaqueMeter = screen.getByRole("button", { name: /^Devin: 70% left/i });
    await expect.element(opaqueMeter).toBeVisible();
    expect(opaqueMeter.element().getAttribute("aria-label")).not.toContain("acct-secret-42");
    (opaqueMeter.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    const details = page.getByRole("dialog");
    await expect.element(details.getByText("Devin", { exact: true })).toBeVisible();
    await expect.element(details.getByText("OE · PE", { exact: true })).toBeVisible();
    expect(details.element().textContent).not.toContain("acct-secret-42");
    expect(details.element().textContent).not.toContain("owner@example.com");
    expect(details.element().textContent).not.toContain("proxy@example.com");
    await userEvent.keyboard("{Escape}");
    await expect.element(details).not.toBeInTheDocument();

    // Composer strips opaque linked stems and unnamed managed instanceId while preserving email redaction.
    const composerReport: UsageLimitsReport = {
      createdAt: checkedAt,
      accounts: [
        {
          id: "hub:acct-secret-42.json",
          driver: ProviderDriverKind.make("acpRegistry"),
          usageProviderKind: "devin",
          label: "CLI Proxy · acct-secret-42",
          limits: { checkedAt, windows: [devinDailyWindow(25)] },
        },
        {
          id: "acpRegistry_opaque_99",
          driver: ProviderDriverKind.make("acpRegistry"),
          usageProviderKind: "devin",
          label: "Devin [acpRegistry_opaque_99]",
          instanceId: ProviderInstanceId.make("acpRegistry_opaque_99"),
          limits: { checkedAt, windows: [devinWeeklyWindow(100)] },
        },
        {
          id: "acpRegistry_email_alias",
          driver: ProviderDriverKind.make("acpRegistry"),
          usageProviderKind: "devin",
          label: "private@example.com [acpRegistry_email_alias]",
          instanceId: ProviderInstanceId.make("acpRegistry_email_alias"),
          displayName: "private@example.com",
          limits: { checkedAt, windows: [devinDailyWindow(50)] },
        },
      ],
      notices: [],
    };
    const item = usageLimitsBannerItem(
      "usage-limits:devin-privacy",
      composerReport,
      EnvironmentId.make("desk"),
      () => {},
    );
    await screen.rerender(
      <div>
        <div data-testid="description">{item.description}</div>
        <div>{item.children}</div>
      </div>,
    );
    const bodyText = screen.container.textContent ?? "";
    expect(bodyText).toContain("Devin · CLI Proxy");
    expect(bodyText).not.toContain("acct-secret-42");
    expect(bodyText).not.toContain("acpRegistry_opaque_99");
    expect(bodyText).not.toContain("private@example.com");
    await expect
      .element(screen.getByRole("button", { name: "Toggle account label visibility" }))
      .toBeVisible();
  });

  it("expires 30-second Devin plan resets across newly allocated snapshot refreshes in pooled views, open popovers, composer, and thread details", async () => {
    using _timers = fakeTimers({ now: Date.parse(checkedAt) });
    const soonResetsAt = new Date(Date.parse(checkedAt) + 30_000).toISOString();

    const buildPresentations = () =>
      deskPresentations([
        managedDevin({
          instanceId: "acpRegistry_soon",
          displayName: "Devin Soon",
          email: "soon@example.com",
          usageProviderKind: "devin",
          windows: [devinDailyWindow(20, soonResetsAt), devinWeeklyWindow(100, "invalid-date")],
        }),
        managedDevin({
          instanceId: "acpRegistry_later",
          displayName: "Devin Later",
          email: "later@example.com",
          usageProviderKind: "devin",
          windows: [devinDailyWindow(40, dailyResetsAt)],
        }),
        managedGenericAcp({
          displayName: "Custom ACP",
          usageProviderKind: "acpRegistry",
        }),
      ]);

    await using screen = await render(
      <UsageLimitsPooled presentations={buildPresentations()} now={Date.parse(checkedAt)} />,
    );

    // Invalid weekly reset keeps genuine 0% without stale reset text.
    await expect
      .element(screen.getByRole("button", { name: /^Devin Soon: 0% left, Weekly$/i }))
      .toBeVisible();
    await expect.element(screen.getByText("↻ +10%")).toBeVisible();

    // Open popover on the 30-second Devin segment via keyboard.
    const soonMeter = screen.getByRole("button", {
      name: /Devin Soon: 80% left.*Resets momentarily/i,
    });
    await expect.element(soonMeter).toBeVisible();
    (soonMeter.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    const details = page.getByRole("dialog");
    await expect.element(details.getByText("80%", { exact: true })).toBeVisible();
    await expect.element(details.getByText("Resets", { exact: true })).toBeVisible();
    await expect.element(details.getByText("Even pace", { exact: true })).toBeVisible();
    await expect.element(details.getByText("Restores", { exact: true })).toBeVisible();

    // Snapshot refresh with newly allocated arrays at +15s (before 30s deadline).
    await act(() => vi.advanceTimersByTime(15_000));
    await screen.rerender(
      <UsageLimitsPooled presentations={buildPresentations()} now={Date.parse(checkedAt)} />,
    );
    await expect.element(details.getByText("Resets", { exact: true })).toBeVisible();

    // Advance +15s across the 30s deadline without a minute tick: open popover and pooled row drop stale reset/pace/refill and pick Devin Later's refill (+20%).
    await act(() => vi.advanceTimersByTime(15_000));
    await expect.element(details.getByText("80%", { exact: true })).toBeVisible();
    expect(details.getByText("Resets", { exact: true }).query()).toBeNull();
    expect(details.getByText("Even pace", { exact: true }).query()).toBeNull();
    expect(details.getByText("Restores", { exact: true }).query()).toBeNull();
    await expect.element(screen.getByText("↻ +20%")).toBeVisible();
    expect(screen.container.textContent).not.toContain("resets now");
    expect(screen.container.textContent).not.toContain("Resets momentarily");

    // Refresh again at +35s with newly allocated stale arrays: stale reset stays suppressed.
    await act(() => vi.advanceTimersByTime(5_000));
    await screen.rerender(
      <UsageLimitsPooled presentations={buildPresentations()} now={Date.parse(checkedAt)} />,
    );
    expect(details.getByText("Resets", { exact: true }).query()).toBeNull();
    expect(screen.container.textContent).not.toContain("resets now");
    await userEvent.keyboard("{Escape}{Escape}");
    await expect.element(details).not.toBeInTheDocument();

    // Composer banner with 30s Devin daily (genuine 0%) + future weekly expires without "resets now".
    vi.setSystemTime(Date.parse(checkedAt));
    const buildComposer = () => {
      const item = usageLimitsBannerItem(
        "usage-limits:devin-subminute",
        {
          createdAt: checkedAt,
          accounts: [
            {
              id: "acpRegistry_devin",
              driver: ProviderDriverKind.make("acpRegistry"),
              usageProviderKind: "devin",
              label: "Devin [acpRegistry_devin]",
              instanceId: ProviderInstanceId.make("acpRegistry_devin"),
              displayName: "Devin",
              limits: {
                checkedAt,
                windows: [devinDailyWindow(100, soonResetsAt), devinWeeklyWindow(40)],
              },
            },
          ],
          notices: [],
        },
        EnvironmentId.make("desk"),
        () => {},
      );
      return <div>{item.children}</div>;
    };
    await screen.rerender(buildComposer());
    await expect.element(screen.getByText("0% left")).toBeVisible();
    await expect.element(screen.getByText("Resets momentarily")).toBeVisible();
    await expect.element(screen.getByText("resets in 3d 0h")).toBeVisible();

    await act(() => vi.advanceTimersByTime(15_000));
    await screen.rerender(buildComposer());
    await expect.element(screen.getByText("Resets momentarily")).toBeVisible();

    await act(() => vi.advanceTimersByTime(15_000));
    await expect.element(screen.getByText("0% left")).toBeVisible();
    expect(screen.container.textContent).not.toContain("Resets momentarily");
    expect(screen.container.textContent).not.toContain("resets now");
    await expect.element(screen.getByText("resets in 2d 23h")).toBeVisible();

    await act(() => vi.advanceTimersByTime(5_000));
    await screen.rerender(buildComposer());
    expect(screen.container.textContent).not.toContain("resets now");

    // ThreadDetailsUsage also expires a 30s Devin plan reset without a minute tick while keeping genuine 0%.
    vi.setSystemTime(Date.parse(checkedAt));
    const buildThreadDetails = () => {
      const provider = managedDevin({
        instanceId: "acpRegistry_devin_td",
        displayName: "Devin",
        usageProviderKind: "devin",
        windows: [devinDailyWindow(100, soonResetsAt), devinWeeklyWindow(40)],
      });
      return (
        <ThreadDetailsUsage
          providerInstanceId={provider.instanceId}
          providers={[provider]}
          sources={[]}
        />
      );
    };
    await screen.rerender(buildThreadDetails());
    const tdDailyLink = screen.getByRole("link", { name: "Daily: 0% left" });
    await expect.element(tdDailyLink).toBeVisible();
    await act(() => vi.advanceTimersByTime(15_000));
    await screen.rerender(buildThreadDetails());
    await act(() => vi.advanceTimersByTime(15_000));
    (tdDailyLink.element() as HTMLElement).focus();
    const tdTooltip = page.getByText("Daily: 0% left");
    await expect.element(tdTooltip).toBeVisible();
    const tdTooltipText = tdTooltip.element().parentElement?.textContent ?? "";
    expect(tdTooltipText).not.toContain("Resets");
    expect(tdTooltipText).not.toContain("resets now");
    await userEvent.keyboard("{Escape}");
  });

  it("sanitizes failed/empty source warnings, zero-account composer notices, and escaped percent/colon linked composer IDs", async () => {
    using _timers = fakeTimers({ now: Date.parse(checkedAt) });
    const presentations = new Map([
      [
        EnvironmentId.make("env-owner"),
        {
          entry: { target: { label: "owner@example.com" } },
          serverConfig: {
            providers: [],
            usageLimitSources: [
              {
                id: UsageLimitSourceId.make("src-a"),
                kind: "cliproxy",
                label: "proxy-a@example.com",
                checkedAt,
                error: "Upstream 502",
                accounts: [],
              },
              {
                id: UsageLimitSourceId.make("src-b"),
                kind: "cliproxy",
                label: "proxy-b@example.com",
                checkedAt,
                error: "Upstream 502",
                accounts: [],
              },
            ] satisfies UsageLimitSourceSnapshots,
          },
        },
      ],
      [
        EnvironmentId.make("env-desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [],
            usageLimitSources: [
              {
                id: UsageLimitSourceId.make("src-empty"),
                kind: "cliproxy",
                label: "proxy-empty@example.com",
                checkedAt,
                accounts: [],
              },
              {
                id: UsageLimitSourceId.make("src-safe"),
                kind: "cliproxy",
                label: "CLI Proxy",
                checkedAt,
                error: "Gateway timeout",
                accounts: [],
              },
            ] satisfies UsageLimitSourceSnapshots,
          },
        },
      ],
    ]);

    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
    );

    const pooledText = screen.container.textContent ?? "";
    expect(pooledText).not.toContain("owner@example.com");
    expect(pooledText).not.toContain("proxy-a@example.com");
    expect(pooledText).not.toContain("proxy-b@example.com");
    expect(pooledText).not.toContain("proxy-empty@example.com");
    await expect.element(screen.getByText("OE · PE (1): Upstream 502")).toBeVisible();
    await expect.element(screen.getByText("OE · PE (2): Upstream 502")).toBeVisible();
    await expect.element(screen.getByText("Desk · PE: No accounts reported.")).toBeVisible();
    await expect.element(screen.getByText("Desk · CLI Proxy: Gateway timeout")).toBeVisible();

    // Zero-account composer report masks duplicate sanitized notices while keeping row count and safe aliases.
    const zeroAccountReport: UsageLimitsReport = {
      createdAt: checkedAt,
      accounts: [],
      notices: [
        "proxy-a@example.com: Timed out",
        "proxy-b@example.com: Timed out",
        "CLI Proxy: Rate limited",
      ],
    };
    const zeroItem = usageLimitsBannerItem(
      "usage-limits:zero-notices",
      zeroAccountReport,
      EnvironmentId.make("desk"),
      () => {},
    );
    await screen.rerender(<div data-testid="zero-composer">{zeroItem.children}</div>);
    const zeroText = screen.getByTestId("zero-composer").element().textContent ?? "";
    expect(zeroText).not.toContain("proxy-a@example.com");
    expect(zeroText).not.toContain("proxy-b@example.com");
    expect(zeroText).toContain("CLI Proxy: Rate limited");
    expect(zeroText.match(/PE: Timed out/g)?.length).toBe(2);

    // Escaped % and : linked IDs from collectProviderUsageLimits stay masked in composer without altering IDs or credits.
    const devinProvider = managedDevin({
      instanceId: "acpRegistry_devin",
      displayName: "Devin",
      usageProviderKind: "devin",
      windows: [devinDailyWindow(10)],
    });
    const escapedSources: UsageLimitSourceSnapshots = [
      {
        id: UsageLimitSourceId.make("hub"),
        kind: "cliproxy",
        label: "CLI Proxy",
        checkedAt,
        accounts: [
          {
            id: "opaque:id.json",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            usageLimits: { checkedAt, windows: [devinDailyWindow(20)] },
          },
          {
            id: "opaque%id",
            workspaceId: "ws:1%2",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            usageLimits: { checkedAt, windows: [devinDailyWindow(30)] },
          },
          {
            id: "opaque%3Aid",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            usageLimits: { checkedAt, windows: [devinDailyWindow(40)] },
          },
          {
            id: "opaque:alpha%part",
            workspaceId: "ws%3Ateam",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            usageLimits: { checkedAt, windows: [devinDailyWindow(50)] },
          },
          {
            id: "private@example.com",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            email: "private@example.com",
            usageLimits: { checkedAt, windows: [devinDailyWindow(60)] },
          },
        ],
      },
    ];
    const collected = collectProviderUsageLimits(
      devinProvider.instanceId,
      [devinProvider],
      escapedSources,
      Date.parse(checkedAt),
    );
    expect(collected).not.toBeNull();
    const reportWithLegacy: UsageLimitsReport = {
      ...collected!,
      accounts: [
        ...collected!.accounts,
        {
          id: "hub:opaque:legacy.json",
          driver: ProviderDriverKind.make("acpRegistry"),
          usageProviderKind: "devin",
          label: "CLI Proxy · opaque:legacy",
          limits: { checkedAt, windows: [devinDailyWindow(70)] },
        },
        {
          id: "hub:opaque%3Aliteral",
          driver: ProviderDriverKind.make("acpRegistry"),
          usageProviderKind: "devin",
          label: "CLI Proxy · opaque%3Aliteral",
          limits: { checkedAt, windows: [devinDailyWindow(80)] },
        },
      ],
    };
    const beforeIds = reportWithLegacy.accounts.map((account) => account.id);
    const assertEscapedHeadings = (container: Element) => {
      const escapedText = container.textContent ?? "";
      expect(escapedText).toContain("Devin · CLI Proxy (1)");
      expect(escapedText).toContain("Devin · CLI Proxy (6)");
      expect(escapedText).not.toContain("Devin · CLI Proxy (7)");
      expect(escapedText).not.toContain("opaque:id");
      expect(escapedText).not.toContain("opaque%id");
      expect(escapedText).not.toContain("opaque%3Aid");
      expect(escapedText).not.toContain("opaque:alpha%part");
      expect(escapedText).not.toContain("opaque:legacy");
      expect(escapedText).not.toContain("opaque%3Aliteral");
      expect(escapedText).not.toContain("private@example.com");
      const rows = Array.from(container.querySelectorAll("div.flex.min-w-0.flex-col.gap-1")).map(
        (row) => row.textContent ?? "",
      );
      const expectedPairs: ReadonlyArray<readonly [string, string]> = [
        ["Devin · CLI Proxy (1)", "60% left"],
        ["Devin · CLI Proxy (2)", "70% left"],
        ["Devin · CLI Proxy (3)", "50% left"],
        ["Devin · CLI Proxy (4)", "80% left"],
        ["Devin · CLI Proxy (5)", "20% left"],
        ["Devin · CLI Proxy (6)", "30% left"],
      ];
      for (const [heading, pct] of expectedPairs) {
        const matched = rows.find((row) => row.includes(heading));
        expect(matched, `expected row for ${heading}`).toBeDefined();
        expect(matched).toContain(pct);
      }
    };
    const escapedItem = usageLimitsBannerItem(
      "usage-limits:escaped-linked",
      reportWithLegacy,
      EnvironmentId.make("desk"),
      () => {},
    );
    await screen.rerender(<div data-testid="escaped-composer">{escapedItem.children}</div>);
    assertEscapedHeadings(screen.getByTestId("escaped-composer").element());
    expect(reportWithLegacy.accounts.map((account) => account.id)).toEqual(beforeIds);
    await expect
      .element(screen.getByRole("button", { name: "Toggle account label visibility" }))
      .toBeVisible();

    const reversedEscapedItem = usageLimitsBannerItem(
      "usage-limits:escaped-linked-reversed",
      { ...reportWithLegacy, accounts: [...reportWithLegacy.accounts].reverse() },
      EnvironmentId.make("desk"),
      () => {},
    );
    await screen.rerender(<div data-testid="escaped-composer">{reversedEscapedItem.children}</div>);
    assertEscapedHeadings(screen.getByTestId("escaped-composer").element());
  });

  it("sanitizes generic ACP, empty-source, and consolidated diagnostics using original sources and disambiguates duplicate masked headings stably", async () => {
    using _timers = fakeTimers({ now: Date.parse(checkedAt) });
    const deskId = EnvironmentId.make("desk");
    const dailyResetsAt = "2026-10-26T00:00:00.000Z";
    const weeklyResetsAt = "2026-11-01T00:00:00.000Z";
    const stopResetsAt = "2026-10-25T16:45:00.000Z";

    // Uses top-level UsageLimitsPanelHarness.

    // 1) Mixed-source generic ACP: Devin row is filtered out, yet original environment sources mask its filename in both account & source diagnostics without touching another environment's filename.
    const genericProvider: ServerProvider = {
      instanceId: ProviderInstanceId.make("acpRegistry_generic"),
      driver: ProviderDriverKind.make("acpRegistry"),
      usageProviderKind: "acpRegistry",
      displayName: "Generic ACP",
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt,
      models: [],
      slashCommands: [],
      skills: [],
      usageLimits: {
        checkedAt,
        windows: [],
        unavailable: {
          reason: "probeFailed",
          message:
            "Generic 503 reading private · opaque:id.json and private · opaque%3Aid.json alongside env-b-secret.json.",
        },
      },
    };
    const mixedSources: UsageLimitSourceSnapshots = [
      {
        id: UsageLimitSourceId.make("mixed-hub"),
        kind: "cliproxy",
        label: "CLI Proxy",
        checkedAt,
        error: "Upstream error reading private · opaque:id.json while probing env-b-secret.json.",
        accounts: [
          {
            id: "private · opaque:id.json",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            usageLimits: { checkedAt, windows: [devinDailyWindow(40)] },
          },
          {
            id: "generic-acp.json",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageLimits: {
              checkedAt,
              windows: [
                {
                  id: "acp-session",
                  kind: "session",
                  label: "Session",
                  usedPercent: 25,
                  resetsAt: dailyResetsAt,
                },
              ],
            },
          },
        ],
      },
    ];

    await using screen = await render(
      <PanelHarness
        providerInstanceId={genericProvider.instanceId}
        providers={[genericProvider]}
        sources={mixedSources}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Open limits" }));
    const genericText = screen.getByTestId("panel-body").element().textContent ?? "";
    expect(genericText).toContain("75% left");
    expect(genericText).toContain("Generic 503 reading");
    expect(genericText).toContain("Upstream error reading");
    expect(genericText).toContain("env-b-secret.json");
    expect(genericText).not.toContain("private · opaque:id.json");
    expect(genericText).not.toContain("private · opaque:id");
    expect(genericText).not.toContain("private · opaque%3Aid.json");

    const dismissButton = screen.getByRole("button", { name: "Dismiss usage limits" });
    (dismissButton.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    expect(screen.container.querySelector('[data-testid="panel-banner"]')).toBeNull();

    // 2) Empty source with no reported rows still masks hidden Devin filename in retained error.
    const emptyGenericProvider: ServerProvider = {
      ...genericProvider,
      instanceId: ProviderInstanceId.make("acpRegistry_empty_generic"),
      usageLimits: undefined,
    };
    const emptySources: UsageLimitSourceSnapshots = [
      {
        id: UsageLimitSourceId.make("empty-hub"),
        kind: "cliproxy",
        label: "CLI Proxy",
        checkedAt,
        error: "Empty source failed reading private · opaque:id.json.",
        accounts: [],
      },
      {
        id: UsageLimitSourceId.make("sibling-devin-hub"),
        kind: "cliproxy",
        label: "Devin Hub",
        checkedAt,
        accounts: [
          {
            id: "private · opaque:id.json",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            usageLimits: { checkedAt, windows: [devinDailyWindow(40)] },
          },
        ],
      },
    ];
    await screen.rerender(
      <PanelHarness
        providerInstanceId={emptyGenericProvider.instanceId}
        providers={[emptyGenericProvider]}
        sources={emptySources}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Open limits" }));
    const emptyText = screen.getByTestId("panel-body").element().textContent ?? "";
    expect(emptyText).toContain("Empty source failed reading");
    expect(emptyText).not.toContain("private · opaque:id.json");
    expect(emptyText).not.toContain("private · opaque:id");

    // 3) Consolidated Devin account keeps managed ID and hub credit target while masking linked filename in retained source warning.
    const olderCheckedAt = "2026-10-25T15:50:00.000Z";
    const nativeDevin: ServerProvider = {
      ...managedDevin({
        instanceId: "acpRegistry_devin",
        displayName: "Devin",
        usageProviderKind: "devin",
        windows: [
          { ...devinDailyWindow(85), resetsAt: dailyResetsAt },
          {
            id: DEVIN_WEEKLY_WINDOW_ID,
            kind: "weekly",
            label: "Weekly",
            usedPercent: 81,
            resetsAt: weeklyResetsAt,
          },
        ],
      }),
      auth: { status: "authenticated", email: "shared@example.com" },
      usageLimits: {
        checkedAt: olderCheckedAt,
        credentialFingerprint: "fp-shared",
        windows: [
          { ...devinDailyWindow(85), resetsAt: dailyResetsAt },
          {
            id: DEVIN_WEEKLY_WINDOW_ID,
            kind: "weekly",
            label: "Weekly",
            usedPercent: 81,
            resetsAt: weeklyResetsAt,
          },
        ],
        resetCredits: { availableCount: 3, nextCreditId: "native-credit" },
      },
    };
    const consolidatedSources: UsageLimitSourceSnapshots = [
      {
        id: UsageLimitSourceId.make("hub"),
        kind: "cliproxy",
        label: "Accounts",
        checkedAt,
        error: "Partial sync warning reading linked-secret:42.json.",
        accounts: [
          {
            id: "linked-secret:42.json",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            usageLimits: {
              checkedAt,
              credentialFingerprint: "fp-shared",
              windows: [
                { ...devinDailyWindow(56), resetsAt: dailyResetsAt },
                {
                  id: DEVIN_WEEKLY_WINDOW_ID,
                  kind: "weekly",
                  label: "Weekly",
                  usedPercent: 50,
                  resetsAt: weeklyResetsAt,
                },
                devinRateLimitWindow({ resetsAt: stopResetsAt, modelIds: ["swe-2"] }),
              ],
              resetCredits: { availableCount: 2, nextCreditId: "hub-credit" },
            },
          },
        ],
      },
    ];
    const consolidatedReport = collectProviderUsageLimits(
      nativeDevin.instanceId,
      [nativeDevin],
      consolidatedSources,
      Date.parse(checkedAt),
    );
    expect(consolidatedReport?.accounts).toHaveLength(1);
    expect(consolidatedReport?.accounts[0]?.id).toBe("acpRegistry_devin");
    expect(consolidatedReport?.accounts[0]?.resetCreditInput).toEqual({
      sourceId: UsageLimitSourceId.make("hub"),
      accountId: "linked-secret:42.json",
      creditId: "hub-credit",
    });

    await screen.rerender(
      <PanelHarness
        providerInstanceId={nativeDevin.instanceId}
        providers={[nativeDevin]}
        sources={consolidatedSources}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Open limits" }));
    const consolidatedText = screen.getByTestId("panel-body").element().textContent ?? "";
    expect(consolidatedText).toContain("44% left");
    expect(consolidatedText).toContain("50% left");
    expect(consolidatedText).toContain("swe-2");
    expect(consolidatedText).toContain("Partial sync warning reading");
    expect(consolidatedText).not.toContain("linked-secret:42.json");
    expect(consolidatedText).not.toContain("linked-secret:42");

    // 4) Reserved literal alias, colliding masked aliases, narrow layout, and independently concealed emails stay distinct across reversal.
    const headingAccounts: UsageLimitsReport["accounts"] = [
      {
        id: "acpRegistry_reserved",
        driver: ProviderDriverKind.make("acpRegistry"),
        usageProviderKind: "devin",
        label: "CLI Proxy (1)",
        instanceId: ProviderInstanceId.make("acpRegistry_reserved"),
        displayName: "CLI Proxy (1)",
        plan: "Team",
        limits: { checkedAt, windows: [devinDailyWindow(15)] },
      },
      {
        id: "devin:hub:alpha.json",
        driver: ProviderDriverKind.make("acpRegistry"),
        usageProviderKind: "devin",
        label: "CLI Proxy · alpha.json",
        plan: "Pro",
        limits: { checkedAt, windows: [devinDailyWindow(30)] },
      },
      {
        id: "devin:hub:beta.json",
        driver: ProviderDriverKind.make("acpRegistry"),
        usageProviderKind: "devin",
        label: "CLI Proxy · beta.json",
        limits: { checkedAt, windows: [devinDailyWindow(60)] },
      },
      {
        id: "devin:hub:alice@example.com",
        driver: ProviderDriverKind.make("acpRegistry"),
        usageProviderKind: "devin",
        label: "CLI Proxy · alice@example.com",
        limits: { checkedAt, windows: [devinDailyWindow(20)] },
      },
      {
        id: "devin:hub:bob@example.com",
        driver: ProviderDriverKind.make("acpRegistry"),
        usageProviderKind: "devin",
        label: "CLI Proxy · bob@example.com",
        limits: { checkedAt, windows: [devinDailyWindow(50)] },
      },
    ];
    const assertDistinctHeadings = (container: Element, aliceRevealed: boolean) => {
      const rows = Array.from(container.querySelectorAll("div.flex.min-w-0.flex-col.gap-1")).map(
        (row) => row.textContent ?? "",
      );
      expect(rows.find((row) => row.includes("Devin · CLI Proxy (1) · Team"))).toContain(
        "85% left",
      );
      expect(rows.find((row) => row.includes("Devin · CLI Proxy (2) · Pro"))).toContain("70% left");
      expect(rows.find((row) => row.includes("Devin · CLI Proxy (3)"))).toContain("40% left");
      const aliceRow = rows.find((row) => row.includes("(1)") && row.includes("80% left"));
      const bobRow = rows.find((row) => row.includes("(2)") && row.includes("50% left"));
      expect(aliceRow).toBeDefined();
      expect(bobRow).toBeDefined();
      if (aliceRevealed) {
        expect(aliceRow).toContain("alice@example.com");
      } else {
        expect(container.textContent ?? "").not.toContain("alice@example.com");
      }
      expect(container.textContent ?? "").not.toContain("bob@example.com");
    };

    const forwardItem = usageLimitsBannerItem(
      "usage-limits:headings-forward",
      { createdAt: checkedAt, accounts: headingAccounts, notices: [] },
      deskId,
      () => {},
    );
    await screen.rerender(
      <div data-testid="headings-composer" style={{ width: 140 }}>
        {forwardItem.children}
      </div>,
    );
    assertDistinctHeadings(screen.getByTestId("headings-composer").element(), false);

    const revealButtons = Array.from(
      screen
        .getByTestId("headings-composer")
        .element()
        .querySelectorAll('button[aria-label="Toggle account label visibility"]'),
    );
    expect(revealButtons).toHaveLength(2);
    (revealButtons[0] as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    const revealedText = screen.getByTestId("headings-composer").element().textContent ?? "";
    expect(revealedText).toContain("alice@example.com");
    expect(revealedText).not.toContain("bob@example.com");
    expect(revealedText).toContain("(1)");
    expect(revealedText).toContain("(2)");

    const reversedItem = usageLimitsBannerItem(
      "usage-limits:headings-reversed",
      { createdAt: checkedAt, accounts: [...headingAccounts].reverse(), notices: [] },
      deskId,
      () => {},
    );
    await screen.rerender(
      <div data-testid="headings-composer" style={{ width: 140 }}>
        {reversedItem.children}
      </div>,
    );
    assertDistinctHeadings(screen.getByTestId("headings-composer").element(), true);
  });

  it("disambiguates colliding AA and anonymous Devin statuses, meters, legends, and popovers stably across reversal and reset reorder", async () => {
    using _timers = fakeTimers({ now: Date.parse(checkedAt) });
    await using _viewport = await setViewport(480, 900);
    const earlierReset = "2026-10-25T17:00:00.000Z";
    const laterReset = "2026-10-25T22:00:00.000Z";

    const buildPresentations = (swapped: boolean) => {
      const alice = managedDevin({
        instanceId: "acpRegistry_a_alice",
        displayName: "alice@acme.com",
        email: "alice@acme.com",
        usageProviderKind: "devin",
        windows: [
          devinDailyWindow(20, swapped ? laterReset : earlierReset),
          devinWeeklyWindow(40),
          devinRateLimitWindow({ resetsAt: rateLimitResetsAt, modelIds: ["swe-1"] }),
        ],
      });
      const alex = managedDevin({
        instanceId: "acpRegistry_b_alex",
        displayName: "alex@alpha.com",
        email: "alex@alpha.com",
        usageProviderKind: "devin",
        windows: [
          devinDailyWindow(60, swapped ? earlierReset : laterReset),
          devinRateLimitWindow({ resetsAt: rateLimitResetsAt, modelIds: ["swe-2"] }),
        ],
      });
      const custom = managedDevin({
        instanceId: "acpRegistry_custom",
        displayName: "Devin Custom",
        usageProviderKind: "devin",
        windows: [devinDailyWindow(10)],
      });
      const linkedAccounts = [
        {
          id: "anon-a.json",
          driver: ProviderDriverKind.make("acpRegistry"),
          usageProviderKind: "devin" as const,
          usageLimits: {
            checkedAt,
            windows: [
              devinDailyWindow(30, swapped ? laterReset : earlierReset),
              devinRateLimitWindow({ resetsAt: rateLimitResetsAt, modelIds: ["swe-3"] }),
            ],
          },
        },
        {
          id: "anon-b.json",
          driver: ProviderDriverKind.make("acpRegistry"),
          usageProviderKind: "devin" as const,
          usageLimits: {
            checkedAt,
            windows: [devinRateLimitWindow({ resetsAt: rateLimitResetsAt, modelIds: ["swe-4"] })],
          },
        },
      ];
      return new Map([
        [
          EnvironmentId.make("desk"),
          {
            entry: { target: { label: "Desk" } },
            serverConfig: {
              providers: swapped ? [custom, alex, alice] : [alice, alex, custom],
              usageLimitSources: [
                {
                  id: UsageLimitSourceId.make("hub"),
                  kind: "cliproxy",
                  label: "CLI Proxy",
                  checkedAt,
                  accounts: swapped ? [...linkedAccounts].reverse() : linkedAccounts,
                },
              ] satisfies UsageLimitSourceSnapshots,
            },
          },
        ],
      ]);
    };

    await using screen = await render(
      <UsageLimitsPooled presentations={buildPresentations(false)} now={Date.parse(checkedAt)} />,
    );

    const assertStableLabels = async () => {
      const containerText = screen.container.textContent ?? "";
      expect(containerText).not.toContain("alice@acme.com");
      expect(containerText).not.toContain("alex@alpha.com");
      expect(containerText).not.toContain("anon-a");
      expect(containerText).not.toContain("anon-b");
      // Unique custom name keeps no suffix; colliding AA and anonymous Devin keep stable (1)/(2) across statuses and meters.
      await expect
        .element(screen.getByRole("button", { name: /^Devin Custom: 90% left/i }))
        .toBeVisible();
      const aa1Meter = screen.getByRole("button", { name: /^AA \(1\): 80% left/i });
      const aa2Meter = screen.getByRole("button", { name: /^AA \(2\): 40% left/i });
      const anon1Meter = screen.getByRole("button", { name: /^Devin \(1\): 70% left/i });
      await expect.element(aa1Meter).toBeVisible();
      await expect.element(aa2Meter).toBeVisible();
      await expect.element(anon1Meter).toBeVisible();
      // Narrow legend rows stay distinguishable and preserve positional segment numbers.
      await expect
        .element(screen.getByRole("button", { name: /Segment \d+ Account AA \(1\) 80%/i }))
        .toBeVisible();
      await expect
        .element(screen.getByRole("button", { name: /Segment \d+ Account AA \(2\) 40%/i }))
        .toBeVisible();
      await expect
        .element(screen.getByRole("button", { name: /Segment \d+ Devin \(1\) 70%/i }))
        .toBeVisible();
      // Inline statuses distinguish both AA accounts and both anonymous accounts (including stop-only anon-b).
      const statusTexts = Array.from(screen.container.querySelectorAll("p")).map(
        (node) => node.textContent ?? "",
      );
      expect(statusTexts.some((t) => t.includes("AA (1)") && t.includes("swe-1"))).toBe(true);
      expect(statusTexts.some((t) => t.includes("AA (2)") && t.includes("swe-2"))).toBe(true);
      expect(statusTexts.some((t) => t.includes("Devin (1)") && t.includes("swe-3"))).toBe(true);
      expect(statusTexts.some((t) => t.includes("Devin (2)") && t.includes("swe-4"))).toBe(true);

      // Keyboard Enter opens popover with matching disambiguated title and redacted email control; Escape closes.
      (aa1Meter.element() as HTMLElement).focus();
      await userEvent.keyboard("{Enter}");
      const details = page.getByRole("dialog");
      expect(details.element().textContent ?? "").toContain("AA (1)");
      expect(details.element().textContent ?? "").not.toContain("alice@acme.com");
      await expect
        .element(details.getByRole("button", { name: "Toggle account email visibility" }))
        .toBeVisible();
      await userEvent.keyboard("{Escape}");
      await expect.element(details).not.toBeInTheDocument();
    };

    await assertStableLabels();

    // Reversing inputs and swapping reset order reorders segments without shifting (1)/(2) identity.
    await screen.rerender(
      <UsageLimitsPooled presentations={buildPresentations(true)} now={Date.parse(checkedAt)} />,
    );
    await assertStableLabels();
  });

  it("handles mixed raw stop deadlines, missing deadlines, and premerged multi-model stops without misleading shared countdowns", async () => {
    using _timers = fakeTimers({ now: Date.parse(checkedAt) });
    const shortReset = new Date(Date.parse(checkedAt) + 10_000).toISOString();
    const longReset = new Date(Date.parse(checkedAt) + 300_000).toISOString();

    const premergedProvider = managedDevin({
      instanceId: "acpRegistry_premerged",
      displayName: "Devin Premerged",
      email: "premerged@example.com",
      usageProviderKind: "devin",
      windows: [
        devinDailyWindow(100),
        devinRateLimitWindow({ resetsAt: longReset, modelIds: ["swe-x", "swe-y"] }),
      ],
    });
    const singleModelProvider = managedDevin({
      instanceId: "acpRegistry_single",
      displayName: "Devin Single",
      email: "single@example.com",
      usageProviderKind: "devin",
      windows: [
        devinDailyWindow(20),
        devinRateLimitWindow({ resetsAt: longReset, modelIds: ["swe-solo"] }),
      ],
    });
    const undatedProvider = managedDevin({
      instanceId: "acpRegistry_undated",
      displayName: "Devin Undated",
      email: "undated@example.com",
      usageProviderKind: "devin",
      windows: [
        devinDailyWindow(40),
        devinRateLimitWindow({ resetsAt: undefined, modelIds: ["swe-undated"] }),
      ],
    });

    await using screen = await render(
      <UsageLimitsPooled
        presentations={deskPresentations([premergedProvider, singleModelProvider, undatedProvider])}
        now={Date.parse(checkedAt)}
      />,
    );

    const statusLine = (prefix: string) =>
      Array.from(screen.container.querySelectorAll("p"))
        .map((node) => node.textContent ?? "")
        .find((text) => text.includes(prefix) && text.includes("Rate limit")) ?? "";

    // Premerged multi-model retains models and suppresses potentially misleading shared countdown.
    expect(statusLine("Devin Premerged")).toContain("swe-x, swe-y");
    expect(statusLine("Devin Premerged")).not.toContain("resets in");
    // Single model keeps its normal countdown; undated never guesses a countdown.
    expect(statusLine("Devin Single")).toContain("swe-solo");
    expect(statusLine("Devin Single")).toContain("resets in 5m");
    expect(statusLine("Devin Undated")).toContain("swe-undated");
    expect(statusLine("Devin Undated")).not.toContain("resets in");
    // Genuine 0% daily readings remain visible.
    await expect
      .element(screen.getByRole("button", { name: /^Devin Premerged: 0% left/i }))
      .toBeVisible();

    // At +300s: underlying expiry tracking still clears premerged and single stops while undated stays.
    await act(() => vi.advanceTimersByTime(300_000));
    expect(statusLine("Devin Premerged")).toBe("");
    expect(statusLine("Devin Single")).toBe("");
    expect(statusLine("Devin Undated")).toContain("swe-undated");

    // Composer with surviving distinct raw stop deadlines expires each scope independently.
    vi.setSystemTime(Date.parse(checkedAt));
    const composerItem = usageLimitsBannerItem(
      "usage-limits:mixed-deadlines",
      {
        createdAt: checkedAt,
        accounts: [
          {
            id: "acpRegistry_mixed",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            label: "Devin Mixed",
            instanceId: ProviderInstanceId.make("acpRegistry_mixed"),
            displayName: "Devin Mixed",
            limits: {
              checkedAt,
              windows: [
                devinDailyWindow(100),
                devinRateLimitWindow({ resetsAt: shortReset, modelIds: ["swe-1"] }),
                devinRateLimitWindow({ resetsAt: longReset, modelIds: ["swe-2"] }),
              ],
            },
          },
          {
            id: "acpRegistry_missing",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            label: "Devin Missing",
            instanceId: ProviderInstanceId.make("acpRegistry_missing"),
            displayName: "Devin Missing",
            limits: {
              checkedAt,
              windows: [
                devinRateLimitWindow({ resetsAt: shortReset, modelIds: ["swe-a"] }),
                devinRateLimitWindow({ resetsAt: undefined, modelIds: ["swe-b"] }),
              ],
            },
          },
        ],
        notices: [],
      },
      EnvironmentId.make("desk"),
      () => {},
    );
    await screen.rerender(<div data-testid="mixed-composer">{composerItem.children}</div>);
    const composerText = () => screen.getByTestId("mixed-composer").element().textContent ?? "";
    expect(composerText()).toContain("0% left");
    expect(composerText()).toContain("swe-1");
    expect(composerText()).toContain("Resets momentarily");
    expect(composerText()).toContain("swe-2");
    expect(composerText()).toContain("resets in 5m");
    expect(composerText()).toContain("swe-a");
    expect(composerText()).toContain("swe-b");

    await act(() => vi.advanceTimersByTime(10_000));
    expect(composerText()).not.toContain("swe-1");
    expect(composerText()).toContain("swe-2");
    expect(composerText()).toContain("resets in 4m");
    expect(composerText()).not.toContain("swe-a");
    expect(composerText()).toContain("swe-b");

    await act(() => vi.advanceTimersByTime(290_000));
    expect(composerText()).not.toContain("swe-2");
    expect(composerText()).toContain("swe-b");

    // ThreadDetailsUsage suppresses misleading reset timestamp for premerged multi-model stops.
    vi.setSystemTime(Date.parse(checkedAt));
    await screen.rerender(
      <ThreadDetailsUsage
        providerInstanceId={premergedProvider.instanceId}
        providers={[premergedProvider]}
        sources={[]}
      />,
    );
    const blockedLink = screen.getByRole("link", {
      name: /Rate limit: Requests for swe-x, swe-y are blocked until the limit resets\./i,
    });
    await expect.element(blockedLink).toBeVisible();
    (blockedLink.element() as HTMLElement).focus();
    const tooltip = page.getByText("Requests for swe-x, swe-y are blocked until the limit resets.");
    await expect.element(tooltip).toBeVisible();
    expect(tooltip.element().parentElement?.textContent ?? "").not.toContain("Resets");
    await userEvent.keyboard("{Escape}");
  });

  it("renders real French localization via GTProvider across visible text, accessible labels, and tooltips", async () => {
    using _timers = fakeTimers({ now: Date.parse(checkedAt) });
    const soonResetsAt = new Date(Date.parse(checkedAt) + 30_000).toISOString();
    const frTranslations = Object.fromEntries(
      Object.entries(fr).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
    );

    const composerItem = usageLimitsBannerItem(
      "usage-limits:devin-fr",
      {
        createdAt: checkedAt,
        accounts: [
          {
            id: "acpRegistry_devin",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            label: "Devin [acpRegistry_devin]",
            instanceId: ProviderInstanceId.make("acpRegistry_devin"),
            displayName: "Devin",
            limits: {
              checkedAt,
              windows: [devinDailyWindow(20, soonResetsAt), devinWeeklyWindow(60)],
            },
          },
        ],
        notices: [],
      },
      EnvironmentId.make("desk"),
      () => {},
    );

    const frThreadProvider = managedDevin({
      instanceId: "acpRegistry_devin",
      displayName: "Devin",
      usageProviderKind: "devin",
      windows: [devinDailyWindow(50, ""), devinWeeklyWindow(50, "")],
    });

    await using screen = await render(
      <GTProvider locale="fr" translations={{ fr: frTranslations }}>
        <div>
          <UsageLimitsPooled
            presentations={deskPresentations([
              managedDevin({
                windows: [devinDailyWindow(20, soonResetsAt), devinWeeklyWindow(60)],
              }),
            ])}
            now={Date.parse(checkedAt)}
          />
          <div data-testid="fr-tied-pool">
            <UsageLimitsPooled
              presentations={deskPresentations([frThreadProvider])}
              now={Date.parse(checkedAt)}
            />
          </div>
          <div data-testid="fr-composer">{composerItem.children}</div>
          <div data-testid="fr-thread">
            <ThreadDetailsUsage
              providerInstanceId={frThreadProvider.instanceId}
              providers={[frThreadProvider]}
              sources={[]}
            />
          </div>
        </div>
      </GTProvider>,
    );

    try {
      await expect.element(screen.getByText("Quotidien", { exact: true }).first()).toBeVisible();
      await expect.element(screen.getByText("Hebdomadaire", { exact: true }).first()).toBeVisible();
      const composer = screen.getByTestId("fr-composer");
      await expect.element(composer.getByText("80 % restant", { exact: true })).toBeVisible();
      await expect
        .element(composer.getByText("Réinitialisation imminente", { exact: true }))
        .toBeVisible();

      const pooledSegment = screen.getByRole("button", { name: /Devin : 80 % restant/i });
      await expect.element(pooledSegment).toBeVisible();

      // Tied 50%/50% French Devin segments without resetsAt stay distinguishable by window label.
      await expect
        .element(
          screen
            .getByTestId("fr-tied-pool")
            .getByRole("button", { name: /^Devin : 50 % restant, Quotidien$/i }),
        )
        .toBeVisible();
      await expect
        .element(
          screen
            .getByTestId("fr-tied-pool")
            .getByRole("button", { name: /^Devin : 50 % restant, Hebdomadaire$/i }),
        )
        .toBeVisible();

      const bar = screen.getByRole("img", {
        name: /Quotidien : 80 % restant.*de la fenêtre restant.*Réinitialisation imminente/i,
      });
      await expect.element(bar).toBeVisible();
      (bar.element() as HTMLElement).focus();
      const tooltip = page.getByText(/80 % restant · .*de la fenêtre restant/i);
      await expect.element(tooltip).toBeVisible();
      const tooltipText = tooltip.element().parentElement?.textContent ?? "";
      expect(tooltipText).toContain("Réinitialisation :");
      expect(tooltipText).toContain("Réinitialisation imminente");
      expect(tooltipText).toContain("La ligne indique où se situerait une consommation régulière.");
      expect(tooltipText).not.toContain("The line is where even spending would be.");
      await userEvent.keyboard("{Escape}");

      const threadRow = screen
        .getByTestId("fr-thread")
        .getByRole("link", { name: /Quotidien:\s*50 % restant/i });
      await expect.element(threadRow).toBeVisible();
      (threadRow.element() as HTMLElement).focus();
      const threadTip = page.getByText("Quotidien : 50 % restant");
      await expect.element(threadTip).toBeVisible();
      const threadTipText = threadTip.element().parentElement?.textContent ?? "";
      expect(threadTipText).toContain("Ouvrir l’utilisation");
      expect(threadTipText).not.toContain("Open usage");
      await userEvent.keyboard("{Escape}");
    } finally {
      await screen.rerender(<GTProvider locale="en" translations={{}} />);
    }
  });

  it("localizes ordinary French account popover reset, remaining, pace, refill, and 10m/4h/3d durations across all 8 web catalogs", async () => {
    using _timers = fakeTimers({ now: Date.parse(checkedAt) });
    const frTranslations = Object.fromEntries(
      Object.entries(fr).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
    );
    const in10m = new Date(Date.parse(checkedAt) + 10 * 60_000).toISOString();
    const in4h = new Date(Date.parse(checkedAt) + 4 * 60 * 60_000).toISOString();
    const in3d2h = new Date(Date.parse(checkedAt) + (3 * 24 + 2) * 60 * 60_000).toISOString();

    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [
              managedDevin({
                instanceId: "acpRegistry_fr_a",
                displayName: "Devin Alpha",
                email: "alpha@example.com",
                usageProviderKind: "devin",
                windows: [devinDailyWindow(20, in10m), devinWeeklyWindow(40, in3d2h)],
              }),
              managedDevin({
                instanceId: "acpRegistry_fr_b",
                displayName: "Devin Beta",
                email: "beta@example.com",
                usageProviderKind: "devin",
                windows: [devinDailyWindow(50, in4h)],
              }),
            ],
          },
        },
      ],
    ]);

    await using screen = await render(
      <GTProvider locale="fr" translations={{ fr: frTranslations }}>
        <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />
      </GTProvider>,
    );

    try {
      // Pool headline uses localized "restant" rather than English "left".
      await expect.element(screen.getByText("restant", { exact: true }).first()).toBeVisible();
      expect(screen.container.textContent ?? "").not.toMatch(/\bleft\b/);

      // Open ordinary future French popover for 10m reset.
      const alphaDaily = screen.getByRole("button", {
        name: /Devin Alpha : 80 % restant.*10 min/i,
      });
      await expect.element(alphaDaily).toBeVisible();
      (alphaDaily.element() as HTMLElement).focus();
      await userEvent.keyboard("{Enter}");
      const dialog10m = page.getByRole("dialog");
      const text10m = dialog10m.element().textContent ?? "";
      expect(text10m).toContain("Connecté");
      expect(text10m).toContain("Restant");
      expect(text10m).toContain("Réinitialisation");
      expect(text10m).toContain("dans 10 min");
      expect(text10m).toContain("Rythme régulier");
      expect(text10m).toContain("restant à ce stade");
      expect(text10m).toContain("Restaure");
      expect(text10m).toContain("du quota");
      expect(text10m).not.toContain("Resets");
      expect(text10m).not.toContain("in 10m");
      expect(text10m).not.toContain("Even pace");
      expect(text10m).not.toContain("Restores");
      await userEvent.keyboard("{Escape}");
      await expect.element(dialog10m).not.toBeInTheDocument();

      // Open ordinary future French popover for 4h reset.
      const betaDaily = screen.getByRole("button", {
        name: /Devin Beta : 50 % restant.*4 h 0 min/i,
      });
      await expect.element(betaDaily).toBeVisible();
      (betaDaily.element() as HTMLElement).focus();
      await userEvent.keyboard("{Enter}");
      const dialog4h = page.getByRole("dialog");
      expect(dialog4h.element().textContent ?? "").toContain("dans 4 h 0 min");
      await userEvent.keyboard("{Escape}");
      await expect.element(dialog4h).not.toBeInTheDocument();

      // Open ordinary future French popover for 3d 2h weekly reset.
      const alphaWeekly = screen.getByRole("button", {
        name: /Devin Alpha : 60 % restant.*3 j 2 h/i,
      });
      await expect.element(alphaWeekly).toBeVisible();
      (alphaWeekly.element() as HTMLElement).focus();
      await userEvent.keyboard("{Enter}");
      const dialog3d = page.getByRole("dialog");
      expect(dialog3d.element().textContent ?? "").toContain("dans 3 j 2 h");
      await userEvent.keyboard("{Escape}");
      await expect.element(dialog3d).not.toBeInTheDocument();
    } finally {
      await screen.rerender(<GTProvider locale="en" translations={{}} />);
    }

    // Verify all 8 non-English web catalogs translate the 15 planner templates plus Signed in.
    const catalogs: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
      ["de", de],
      ["es", es],
      ["fr", fr],
      ["ja", ja],
      ["ko", ko],
      ["pt-BR", ptBR],
      ["ru", ru],
      ["zh", zh],
    ];
    for (const [locale, catalog] of catalogs) {
      expect(catalog["0d2c1db7fa27153e"], `${locale} Resets`).not.toBe("Resets");
      if (locale !== "de") {
        expect(catalog["522713f306fbe418"], `${locale} in {duration}`).not.toBe("in {duration}");
      }
      expect(catalog["d54b94665b443500"], `${locale} tomorrow at {time}`).not.toBe(
        "tomorrow at {time}",
      );
      if (locale !== "pt-BR") {
        expect(catalog["1b503134018285f4"], `${locale} {days}d {hours}h`).not.toBe(
          "{days}d {hours}h",
        );
      }
      expect(catalog["a856dc3afb8272cb"], `${locale} {hours}h {minutes}m`).not.toBe(
        "{hours}h {minutes}m",
      );
      expect(catalog["7ac52df3f6b0a072"], `${locale} {minutes}m`).not.toBe("{minutes}m");
      expect(catalog["96ac6f028d358793"], `${locale} Left`).not.toBe("Left");
      expect(catalog["a00e74aaa421c524"], `${locale} left`).not.toBe("left");
      expect(catalog["1b16346722b65812"], `${locale} window left`).not.toBe(
        "{timeLeft}% of the window left",
      );
      expect(catalog["e164fc7ee32dd6a4"], `${locale} Even pace`).not.toBe("Even pace");
      expect(catalog["f017b7b86d1968e8"], `${locale} left by now`).not.toBe(
        "{timeLeft}% left by now",
      );
      expect(catalog["07fdf12ac5b965fa"], `${locale} Restores`).not.toBe("Restores");
      expect(catalog["0bd938825ffcf992"], `${locale} of pool`).not.toBe("+{percent}% of pool");
      expect(catalog["e27d2cb964df5dd5"], `${locale} empty source`).not.toBe(
        "{source}: No accounts reported.",
      );
      expect(catalog["42a2622893a6bced"], `${locale} probe failed`).not.toBe(
        "Could not read limits.",
      );
      expect(catalog["9e8db85a88bbfa4a"], `${locale} Signed in`).not.toBe("Signed in");
      if (locale !== "fr" && locale !== "pt-BR") {
        expect(catalog["69246abb2f659af2"], `${locale} Via`).not.toBe("Via");
      }
    }
  });

  it("sanitizes email-bearing Devin account diagnostics across composer, pooled inline status, and thread details", async () => {
    using _timers = fakeTimers({ now: Date.parse(checkedAt) });
    const probeProvider = managedDevin({
      instanceId: "acpRegistry_probe_email",
      displayName: "Devin Probe",
      usageProviderKind: "devin",
      windows: [devinDailyWindow(25)],
      unavailable: {
        reason: "probeFailed",
        message: "503 while reading private@example.com.",
      },
    });
    const windowlessProvider = managedDevin({
      instanceId: "acpRegistry_windowless_email",
      displayName: "Devin Empty",
      usageProviderKind: "devin",
      windows: [],
      unavailable: {
        reason: "unsupported",
        message: "Sign in again for ops@corp.test.",
      },
    });
    const linkedProbeSources: UsageLimitSourceSnapshots = [
      {
        id: UsageLimitSourceId.make("src-west-hub-err"),
        kind: "cliproxy" as const,
        label: "West Hub Err",
        checkedAt,
        error: "503 while reading private · opaque:id.json. Retry later.",
        accounts: [
          {
            id: "private · opaque:id.json",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin" as const,
            usageLimits: { checkedAt, windows: [] },
          },
        ],
      },
      {
        id: UsageLimitSourceId.make("src-west-hub"),
        kind: "cliproxy" as const,
        label: "West Hub",
        checkedAt,
        accounts: [
          {
            id: "private · opaque:id.json",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin" as const,
            usageLimits: {
              checkedAt,
              windows: [devinDailyWindow(40)],
              unavailable: {
                reason: "probeFailed" as const,
                message: "503 while reading private · opaque:id.json. Retry later.",
              },
            },
          },
          {
            id: "private · opaque%3Aid.json",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin" as const,
            usageLimits: {
              checkedAt,
              windows: [],
              unavailable: {
                reason: "unsupported" as const,
                message:
                  "503 while reading private · opaque%3Aid and private · opaque:id. Retry later.",
              },
            },
          },
          {
            id: "a.json",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin" as const,
            usageLimits: {
              checkedAt,
              windows: [],
              unavailable: {
                reason: "probeFailed" as const,
                message: "503 while reading a.json and /tmp/a. Retry a moment later.",
              },
            },
          },
          {
            id: "private · team@acme.com.json",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin" as const,
            usageLimits: {
              checkedAt,
              windows: [],
              unavailable: {
                reason: "probeFailed" as const,
                message: "503 while reading private · team@acme.com.json for ops@corp.test.",
              },
            },
          },
        ],
      },
    ];
    const threadMergedProvider = managedDevin({
      instanceId: "acpRegistry_thread_linked_diag",
      displayName: "Devin Thread",
      email: "thread-diag@example.com",
      usageProviderKind: "devin",
      windows: [],
      unavailable: {
        reason: "probeFailed",
        message: "503 while reading private · opaque:id.json. Retry later.",
      },
    });
    const presentations = new Map([
      [
        EnvironmentId.make("env-email"),
        {
          entry: { target: { label: "host@internal.test" } },
          serverConfig: {
            providers: [probeProvider, windowlessProvider],
            usageLimitSources: [
              {
                id: UsageLimitSourceId.make("src-fail"),
                kind: "cliproxy" as const,
                label: "failed@source.test",
                checkedAt,
                error: "503 while reading private@example.com.",
                accounts: [],
              },
              {
                id: UsageLimitSourceId.make("src-empty"),
                kind: "cliproxy" as const,
                label: "empty@source.test",
                checkedAt,
                accounts: [],
              },
              {
                id: UsageLimitSourceId.make("src-linked"),
                kind: "cliproxy" as const,
                label: "linked@source.test",
                checkedAt,
                accounts: [
                  {
                    id: "linked-probe.json",
                    driver: ProviderDriverKind.make("acpRegistry"),
                    usageProviderKind: "devin" as const,
                    usageLimits: {
                      checkedAt,
                      windows: [devinDailyWindow(40)],
                      unavailable: {
                        reason: "probeFailed" as const,
                        message: "503 while reading private@example.com.",
                      },
                    },
                  },
                ],
              },
              ...linkedProbeSources,
            ],
          },
        },
      ],
      [
        EnvironmentId.make("env-other"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: { providers: [] },
        },
      ],
    ]);

    const composerItem = usageLimitsBannerItem(
      "usage-limits:diag-privacy",
      {
        createdAt: checkedAt,
        accounts: [
          {
            id: probeProvider.instanceId,
            driver: probeProvider.driver,
            usageProviderKind: "devin",
            label: "Devin Probe",
            instanceId: probeProvider.instanceId,
            displayName: "Devin Probe",
            limits: probeProvider.usageLimits!,
          },
          {
            id: windowlessProvider.instanceId,
            driver: windowlessProvider.driver,
            usageProviderKind: "devin",
            label: "Devin Empty",
            instanceId: windowlessProvider.instanceId,
            displayName: "Devin Empty",
            limits: windowlessProvider.usageLimits!,
          },
          {
            id: "src-west-hub:private · opaque%3Aid.json",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            label: "West Hub · private · opaque:id",
            limits: {
              checkedAt,
              windows: [devinDailyWindow(40)],
              unavailable: {
                reason: "probeFailed",
                message: "503 while reading private · opaque:id.json. Retry later.",
              },
            },
          },
          {
            id: "src-west-hub:a.json",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            label: "West Hub · a",
            limits: {
              checkedAt,
              windows: [],
              unavailable: {
                reason: "unsupported",
                message: "503 while reading a.json and 'a'. Retry a moment later.",
              },
            },
          },
        ],
        notices: ["West Hub: 503 while reading private · opaque:id. Retry later."],
      },
      EnvironmentId.make("env-email"),
      () => {},
    );

    await using screen = await render(
      <div>
        <div data-testid="diag-pool">
          <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />
        </div>
        <div data-testid="diag-composer">{composerItem.children}</div>
        <div data-testid="diag-thread">
          <ThreadDetailsUsage
            providerInstanceId={probeProvider.instanceId}
            providers={[probeProvider]}
            sources={[]}
          />
        </div>
        <div data-testid="diag-thread-linked">
          <ThreadDetailsUsage
            providerInstanceId={threadMergedProvider.instanceId}
            providers={[threadMergedProvider]}
            sources={linkedProbeSources}
          />
        </div>
      </div>,
    );

    const poolText = screen.getByTestId("diag-pool").element().textContent ?? "";
    expect(poolText).toContain("503 while reading PE.");
    expect(poolText).toContain("Sign in again for OC.");
    expect(poolText).toContain("Retry a moment later.");
    expect(poolText).toContain("Retry later.");
    expect(poolText).not.toContain("private@example.com");
    expect(poolText).not.toContain("ops@corp.test");
    expect(poolText).not.toContain("host@internal.test");
    expect(poolText).not.toContain("failed@source.test");
    expect(poolText).not.toContain("empty@source.test");
    expect(poolText).not.toContain("linked@source.test");
    expect(poolText).not.toContain("private · opaque:id");
    expect(poolText).not.toContain("private · opaque%3Aid");
    expect(poolText).not.toContain("opaque:id.json");
    expect(poolText).not.toContain("a.json");
    expect(poolText).not.toContain("/tmp/a");
    expect(poolText).not.toContain("private · team@acme.com");

    const composerText = screen.getByTestId("diag-composer").element().textContent ?? "";
    expect(composerText).toContain("503 while reading PE.");
    expect(composerText).toContain("Sign in again for OC.");
    expect(composerText).toContain("Retry a moment later.");
    expect(composerText).toContain("Retry later.");
    expect(composerText).not.toContain("private@example.com");
    expect(composerText).not.toContain("ops@corp.test");
    expect(composerText).not.toContain("private · opaque:id");
    expect(composerText).not.toContain("a.json");
    expect(composerText).not.toContain("'a'");

    const threadLink = screen.getByTestId("diag-thread").getByRole("link", {
      name: /Limits: 503 while reading PE\./,
    });
    await expect.element(threadLink).toBeVisible();
    expect(threadLink.element().getAttribute("aria-label") ?? "").not.toContain(
      "private@example.com",
    );
    (threadLink.element() as HTMLElement).focus();
    const tooltip = page.getByText("503 while reading PE.").last();
    await expect.element(tooltip).toBeVisible();
    expect(tooltip.element().textContent ?? "").not.toContain("private@example.com");
    await userEvent.keyboard("{Escape}");

    const threadLinkedLink = screen.getByTestId("diag-thread-linked").getByRole("link", {
      name: /Limits: 503 while reading .*Retry later\./,
    });
    await expect.element(threadLinkedLink).toBeVisible();
    const linkedAria = threadLinkedLink.element().getAttribute("aria-label") ?? "";
    expect(linkedAria).not.toContain("private · opaque:id");
    expect(linkedAria).not.toContain(".json");
    (threadLinkedLink.element() as HTMLElement).focus();
    const linkedTip = page.getByText(/503 while reading .*Retry later\./).last();
    await expect.element(linkedTip).toBeVisible();
    expect(linkedTip.element().textContent ?? "").not.toContain("private · opaque:id");
    expect(linkedTip.element().textContent ?? "").not.toContain(".json");
    await userEvent.keyboard("{Escape}");
  });

  it("strips composite middle-dot linked filenames across encoded, legacy, workspace, and source-dot forms while preserving unrelated context and email toggles", async () => {
    using _timers = fakeTimers({ now: Date.parse(checkedAt) });
    const devinProvider = managedDevin({
      instanceId: "acpRegistry_dot_parent",
      displayName: "Devin",
      usageProviderKind: "devin",
      windows: [devinDailyWindow(10)],
    });
    const sources: UsageLimitSourceSnapshots = [
      {
        id: UsageLimitSourceId.make("hub"),
        kind: "cliproxy",
        label: "Office · West",
        checkedAt,
        accounts: [
          {
            id: "private · opaque:id.json",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            usageLimits: { checkedAt, windows: [devinDailyWindow(20)] },
          },
          {
            id: "private · opaque%id.json",
            workspaceId: "ws:team",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            usageLimits: { checkedAt, windows: [devinDailyWindow(30)] },
          },
          {
            id: "private · opaque%3Aid.json",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            usageLimits: { checkedAt, windows: [devinDailyWindow(40)] },
          },
        ],
      },
    ];
    const collected = collectProviderUsageLimits(
      devinProvider.instanceId,
      [devinProvider],
      sources,
      Date.parse(checkedAt),
    );
    expect(collected).not.toBeNull();
    const report: UsageLimitsReport = {
      ...collected!,
      accounts: [
        ...collected!.accounts,
        {
          id: "devin:hub:private · opaque%3Aid.json",
          driver: ProviderDriverKind.make("acpRegistry"),
          usageProviderKind: "devin",
          label: "CLI Proxy · private · opaque:id",
          limits: { checkedAt, windows: [devinDailyWindow(50)] },
        },
        {
          id: "hub:private · opaque:legacy.json:ws-1",
          driver: ProviderDriverKind.make("acpRegistry"),
          usageProviderKind: "devin",
          label: "CLI Proxy · private · opaque:legacy",
          limits: { checkedAt, windows: [devinDailyWindow(55)] },
        },
        {
          id: "devin:desk:hub:private · opaque%3Aprefixed.json",
          driver: ProviderDriverKind.make("acpRegistry"),
          usageProviderKind: "devin",
          label: "Office · West · private · opaque:prefixed.json",
          limits: { checkedAt, windows: [devinDailyWindow(60)] },
        },
        {
          id: "hub:private · bare%3Aonly.json",
          driver: ProviderDriverKind.make("acpRegistry"),
          usageProviderKind: "devin",
          label: "private · bare:only",
          limits: { checkedAt, windows: [devinDailyWindow(65)] },
        },
        {
          id: "hub:devin-work.json",
          driver: ProviderDriverKind.make("acpRegistry"),
          usageProviderKind: "devin",
          label: "CLI Proxy · Work",
          limits: { checkedAt, windows: [devinDailyWindow(70)] },
        },
        {
          id: "hub:private · hidden%3Awith%25mail.json",
          driver: ProviderDriverKind.make("acpRegistry"),
          usageProviderKind: "devin",
          label: "Office · team@acme.com · private · hidden:with%mail",
          limits: { checkedAt, windows: [devinDailyWindow(75)] },
        },
      ],
    };
    const beforeSnapshot = report.accounts.map((account) => ({
      id: account.id,
      resetCreditInput: account.resetCreditInput,
    }));

    const item = usageLimitsBannerItem(
      "usage-limits:composite-filenames",
      report,
      EnvironmentId.make("desk"),
      () => {},
    );
    await using screen = await render(<div data-testid="composite-composer">{item.children}</div>);

    const text = screen.getByTestId("composite-composer").element().textContent ?? "";
    expect(text).toContain("Devin · Office · West");
    expect(text).toContain("Devin · CLI Proxy · Work");
    expect(text).toContain("Devin · CLI Proxy");
    expect(text).not.toContain("private");
    expect(text).not.toContain("opaque:id");
    expect(text).not.toContain("opaque%id");
    expect(text).not.toContain("opaque%3Aid");
    expect(text).not.toContain("opaque:legacy");
    expect(text).not.toContain("opaque:prefixed");
    expect(text).not.toContain("bare:only");
    expect(text).not.toContain("hidden:with%mail");
    expect(text).not.toContain("team@acme.com");
    await expect
      .element(screen.getByRole("button", { name: "Toggle account label visibility" }))
      .toBeVisible();
    expect(
      report.accounts.map((account) => ({
        id: account.id,
        resetCreditInput: account.resetCreditInput,
      })),
    ).toEqual(beforeSnapshot);
  });

  it("reserves existing numbered aliases across pool labels and duplicate warning subjects stably across reordering", async () => {
    using _timers = fakeTimers({ now: Date.parse(checkedAt) });
    await using _viewport = await setViewport(480, 900);
    const earlierReset = "2026-10-25T17:00:00.000Z";
    const laterReset = "2026-10-25T22:00:00.000Z";

    const buildPresentations = (swapped: boolean) => {
      const devinOne = managedDevin({
        instanceId: "acpRegistry_named_one",
        displayName: "Devin (1)",
        usageProviderKind: "devin",
        windows: [
          devinDailyWindow(15, swapped ? laterReset : earlierReset),
          devinRateLimitWindow({ resetsAt: rateLimitResetsAt, modelIds: ["swe-one"] }),
        ],
      });
      const aaOne = managedDevin({
        instanceId: "acpRegistry_aa_one",
        displayName: "AA (1)",
        usageProviderKind: "devin",
        windows: [devinDailyWindow(25, earlierReset)],
      });
      const alice = managedDevin({
        instanceId: "acpRegistry_aa_alice",
        displayName: "alice@acme.com",
        email: "alice@acme.com",
        usageProviderKind: "devin",
        windows: [devinDailyWindow(35, swapped ? earlierReset : laterReset)],
      });
      const alex = managedDevin({
        instanceId: "acpRegistry_aa_alex",
        displayName: "alex@alpha.com",
        email: "alex@alpha.com",
        usageProviderKind: "devin",
        windows: [devinDailyWindow(45, swapped ? laterReset : earlierReset)],
      });
      const workA = managedDevin({
        instanceId: "acpRegistry_work_a",
        displayName: "Work",
        usageProviderKind: "devin",
        windows: [],
        unavailable: { reason: "probeFailed", message: "503" },
      });
      const workB = managedDevin({
        instanceId: "acpRegistry_work_b",
        displayName: "Work",
        usageProviderKind: "devin",
        windows: [],
        unavailable: { reason: "probeFailed", message: "503" },
      });
      const workOne = managedDevin({
        instanceId: "acpRegistry_work_one",
        displayName: "Work (1)",
        usageProviderKind: "devin",
        windows: [],
        unavailable: { reason: "probeFailed", message: "503" },
      });

      const providers = swapped
        ? [workOne, workB, workA, alex, alice, aaOne, devinOne]
        : [devinOne, aaOne, alice, alex, workA, workB, workOne];
      const emptySources = [
        {
          id: UsageLimitSourceId.make("src-a"),
          kind: "cliproxy" as const,
          label: "Branch",
          checkedAt,
          accounts: [],
        },
        {
          id: UsageLimitSourceId.make("src-b"),
          kind: "cliproxy" as const,
          label: "Branch",
          checkedAt,
          accounts: [],
        },
        {
          id: UsageLimitSourceId.make("src-one"),
          kind: "cliproxy" as const,
          label: "Branch (1)",
          checkedAt,
          accounts: [],
        },
      ];
      const linkedAccounts = [
        {
          id: "anon-a.json",
          driver: ProviderDriverKind.make("acpRegistry"),
          usageProviderKind: "devin" as const,
          usageLimits: {
            checkedAt,
            windows: [
              devinDailyWindow(55, swapped ? earlierReset : laterReset),
              devinRateLimitWindow({ resetsAt: rateLimitResetsAt, modelIds: ["swe-anon-a"] }),
            ],
          },
        },
        {
          id: "anon-b.json",
          driver: ProviderDriverKind.make("acpRegistry"),
          usageProviderKind: "devin" as const,
          usageLimits: {
            checkedAt,
            windows: [
              devinDailyWindow(65, swapped ? laterReset : earlierReset),
              devinRateLimitWindow({ resetsAt: rateLimitResetsAt, modelIds: ["swe-anon-b"] }),
            ],
          },
        },
      ];

      return new Map([
        [
          EnvironmentId.make("desk"),
          {
            entry: { target: { label: "Desk" } },
            serverConfig: {
              providers,
              usageLimitSources: [
                ...(swapped ? [...emptySources].reverse() : emptySources),
                {
                  id: UsageLimitSourceId.make("hub-anon"),
                  kind: "cliproxy" as const,
                  label: "CLI Proxy",
                  checkedAt,
                  accounts: swapped ? [...linkedAccounts].reverse() : linkedAccounts,
                },
              ],
            },
          },
        ],
      ]);
    };

    await using screen = await render(
      <UsageLimitsPooled presentations={buildPresentations(false)} now={Date.parse(checkedAt)} />,
    );

    const assertDistinctLabels = async () => {
      await expect
        .element(screen.getByRole("button", { name: /^Devin \(1\): 85% left/i }))
        .toBeVisible();
      await expect
        .element(screen.getByRole("button", { name: /^Devin \(2\): 45% left/i }))
        .toBeVisible();
      await expect
        .element(screen.getByRole("button", { name: /^Devin \(3\): 35% left/i }))
        .toBeVisible();
      await expect
        .element(screen.getByRole("button", { name: /^AA \(1\): 75% left/i }))
        .toBeVisible();
      await expect
        .element(screen.getByRole("button", { name: /^AA \(2\): 55% left/i }))
        .toBeVisible();
      await expect
        .element(screen.getByRole("button", { name: /^AA \(3\): 65% left/i }))
        .toBeVisible();

      const text = screen.container.textContent ?? "";
      expect(text).toContain("Work (1): 503");
      expect(text).toContain("Work (2): 503");
      expect(text).toContain("Work (3): 503");
      expect(text.match(/Work \(1\): 503/g)?.length).toBe(1);
      expect(text).toContain("Branch (1): No accounts reported.");
      expect(text).toContain("Branch (2): No accounts reported.");
      expect(text).toContain("Branch (3): No accounts reported.");
      expect(text.match(/Branch \(1\): No accounts reported\./g)?.length).toBe(1);
    };

    await assertDistinctLabels();
    await screen.rerender(
      <UsageLimitsPooled presentations={buildPresentations(true)} now={Date.parse(checkedAt)} />,
    );
    await assertDistinctLabels();
  });

  it("allocates one consistent identity set across healthy, stop-only, and failed Devin accounts plus tied Daily/Weekly buttons without resetsAt", async () => {
    using _timers = fakeTimers({ now: Date.parse(checkedAt) });
    await using _viewport = await setViewport(480, 900);
    const in10m = new Date(Date.parse(checkedAt) + 10 * 60_000).toISOString();

    const makeWorkHealthy = (instanceId: string, displayName: string, usedPercent: number) =>
      managedDevin({
        instanceId,
        displayName,
        usageProviderKind: "devin",
        windows: [devinDailyWindow(usedPercent, ""), devinWeeklyWindow(usedPercent, "")],
      });
    const makeWorkFailed = (instanceId: string, displayName: string, withStop = false) =>
      managedDevin({
        instanceId,
        displayName,
        usageProviderKind: "devin",
        windows: withStop
          ? [devinRateLimitWindow({ resetsAt: in10m, modelIds: ["swe-stop"] })]
          : [],
        unavailable: { reason: "probeFailed", message: "503" },
      });

    // 1) Lone healthy Work (1) + two failing Work -> Work (1) meter + Work (2)/Work (3) warnings, tied 50% Daily/Weekly distinct.
    const lonePresentations = (swapped: boolean) => {
      const workOne = makeWorkHealthy("acpRegistry_work_one", "Work (1)", 50);
      const workA = makeWorkFailed("acpRegistry_work_a", "Work");
      const workB = makeWorkFailed("acpRegistry_work_b", "Work");
      return deskPresentations(swapped ? [workB, workA, workOne] : [workOne, workA, workB]);
    };

    await using screen = await render(
      <UsageLimitsPooled presentations={lonePresentations(false)} now={Date.parse(checkedAt)} />,
    );

    const assertLoneCompeting = async () => {
      const dailyBtn = screen.getByRole("button", { name: /^Work \(1\): 50% left, Daily$/i });
      const weeklyBtn = screen.getByRole("button", { name: /^Work \(1\): 50% left, Weekly$/i });
      await expect.element(dailyBtn).toBeVisible();
      await expect.element(weeklyBtn).toBeVisible();
      await expect
        .element(screen.getByRole("button", { name: /Segment 1.*Work \(1\).*50%.*Daily/i }))
        .toBeVisible();
      await expect
        .element(screen.getByRole("button", { name: /Segment 1.*Work \(1\).*50%.*Weekly/i }))
        .toBeVisible();
      const text = screen.container.textContent ?? "";
      expect(text).toContain("Work (2): 503");
      expect(text).toContain("Work (3): 503");
      expect(text).not.toContain("Work (1): 503");

      // Enter/Escape on tied Daily button opens popover with Work (1).
      (dailyBtn.element() as HTMLElement).focus();
      await userEvent.keyboard("{Enter}");
      const dialog = page.getByRole("dialog");
      await expect.element(dialog).toBeVisible();
      expect(dialog.element().textContent ?? "").toContain("Work (1)");
      await userEvent.keyboard("{Escape}");
      await expect.element(dialog).not.toBeInTheDocument();
    };
    await assertLoneCompeting();
    await screen.rerender(
      <UsageLimitsPooled presentations={lonePresentations(true)} now={Date.parse(checkedAt)} />,
    );
    await assertLoneCompeting();

    // 2) Reverse roles: failed Work (1) + two healthy Work -> Work (2)/Work (3) meters + Work (1): 503.
    const reversePresentations = (swapped: boolean) => {
      const workOne = makeWorkFailed("acpRegistry_work_one", "Work (1)");
      const workA = makeWorkHealthy("acpRegistry_work_a", "Work", 20);
      const workB = makeWorkHealthy("acpRegistry_work_b", "Work", 40);
      return deskPresentations(swapped ? [workB, workA, workOne] : [workOne, workA, workB]);
    };
    await screen.rerender(
      <UsageLimitsPooled presentations={reversePresentations(false)} now={Date.parse(checkedAt)} />,
    );
    const assertReversed = async () => {
      await expect
        .element(screen.getByRole("button", { name: /^Work \(2\): 80% left, Daily$/i }))
        .toBeVisible();
      await expect
        .element(screen.getByRole("button", { name: /^Work \(3\): 60% left, Daily$/i }))
        .toBeVisible();
      const text = screen.container.textContent ?? "";
      expect(text).toContain("Work (1): 503");
      expect(text).not.toContain("Work (2): 503");
      expect(text).not.toContain("Work (3): 503");
    };
    await assertReversed();
    await screen.rerender(
      <UsageLimitsPooled presentations={reversePresentations(true)} now={Date.parse(checkedAt)} />,
    );
    await assertReversed();

    // 3) Two healthy Work + two failed Work (one stop-only!) -> four distinct identities Work (1)..(4), stop-only keeps one identity across status, warning, and expiry.
    const fourWorkPresentations = (swapped: boolean) => {
      const healthyA = makeWorkHealthy("acpRegistry_work_1", "Work", 15);
      const healthyB = makeWorkHealthy("acpRegistry_work_2", "Work", 35);
      const stopFailed = makeWorkFailed("acpRegistry_work_3", "Work", true);
      const pureFailed = makeWorkFailed("acpRegistry_work_4", "Work", false);
      const providers = swapped
        ? [pureFailed, stopFailed, healthyB, healthyA]
        : [healthyA, healthyB, stopFailed, pureFailed];
      return deskPresentations(providers);
    };
    await screen.rerender(
      <UsageLimitsPooled
        presentations={fourWorkPresentations(false)}
        now={Date.parse(checkedAt)}
      />,
    );
    const assertFourWork = async () => {
      await expect
        .element(screen.getByRole("button", { name: /^Work \(1\): 85% left, Daily$/i }))
        .toBeVisible();
      await expect
        .element(screen.getByRole("button", { name: /^Work \(2\): 65% left, Daily$/i }))
        .toBeVisible();
      const text = screen.container.textContent ?? "";
      expect(text).toContain("Work (3): 503");
      expect(text).toContain("Work (4): 503");
      expect(text).not.toContain("Work (1): 503");
      expect(text).not.toContain("Work (2): 503");
      expect(text).not.toContain("Work (5)");
      expect(text).toContain("Work (3)");
      expect(text).toContain("swe-stop");
    };
    await assertFourWork();
    await screen.rerender(
      <UsageLimitsPooled presentations={fourWorkPresentations(true)} now={Date.parse(checkedAt)} />,
    );
    await assertFourWork();

    // Expire stop-only sibling at +10m: Work (3) drops stop status while keeping Work (3): 503 & Work (4): 503.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10 * 60_000);
    });
    const afterExpiry = screen.container.textContent ?? "";
    expect(afterExpiry).not.toContain("swe-stop");
    expect(afterExpiry).toContain("Work (3): 503");
    expect(afterExpiry).toContain("Work (4): 503");
    expect(afterExpiry).not.toContain("Work (1): 503");
    expect(afterExpiry).not.toContain("Work (2): 503");
  });

  it("advances web Devin pooled countdowns from 10m to 2m after eight minutes without refresh, keeps non-Devin static, and stops ticking when filtered out", async () => {
    using _timers = fakeTimers({ now: Date.parse(checkedAt) });
    let activeMinuteSubscribers = 0;
    const realSubscribe = minuteTick.subscribe;
    const subscribeSpy = vi.spyOn(minuteTick, "subscribe").mockImplementation((listener) => {
      activeMinuteSubscribers += 1;
      const unsubscribe = realSubscribe(listener);
      return () => {
        activeMinuteSubscribers -= 1;
        unsubscribe();
      };
    });
    const in10m = new Date(Date.parse(checkedAt) + 10 * 60_000).toISOString();
    const in30s = new Date(Date.parse(checkedAt) + 30_000).toISOString();

    const devin = managedDevin({
      instanceId: "acpRegistry_live_clock",
      displayName: "Devin Clock",
      usageProviderKind: "devin",
      windows: [
        devinDailyWindow(20, in10m),
        devinRateLimitWindow({ resetsAt: in10m, modelIds: ["swe-live"] }),
        devinRateLimitWindow({ resetsAt: in30s, modelIds: ["swe-short"] }),
      ],
    });
    const otherAcp = managedGenericAcp({
      instanceId: "acpRegistry_static_other",
      displayName: "Other ACP",
      windows: [
        {
          id: "acp-session",
          kind: "session",
          label: "Session",
          usedPercent: 40,
          resetsAt: in10m,
        },
      ],
    });

    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: { providers: [devin, otherAcp] },
        },
      ],
    ]);

    const registry = AtomRegistry.make();
    registry.set(presentationsAtom.current!, presentations);
    const composerItem = usageLimitsBannerItem(
      "usage-limits:live-clock",
      {
        createdAt: checkedAt,
        accounts: [
          {
            id: devin.instanceId,
            driver: devin.driver,
            usageProviderKind: "devin",
            label: "Devin Clock",
            instanceId: devin.instanceId,
            displayName: "Devin Clock",
            limits: devin.usageLimits!,
          },
        ],
        notices: [],
      },
      EnvironmentId.make("desk"),
      () => {},
    );

    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <div data-testid="live-pool">
          <UsageLimitsSection
            selectedEnvironmentIds={null}
            hiddenProviders={new Set()}
            now={Date.parse(checkedAt)}
          />
        </div>
        <div data-testid="live-composer">{composerItem.children}</div>
        <div data-testid="live-thread">
          <ThreadDetailsUsage
            providerInstanceId={devin.instanceId}
            providers={[devin]}
            sources={[]}
          />
        </div>
      </RegistryContext.Provider>,
    );

    const devinButton = screen.getByRole("button", { name: /Devin Clock: 80% left.*10m/i });
    await expect.element(devinButton).toBeVisible();
    (devinButton.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    const openDialog = page.getByRole("dialog");
    await expect.element(openDialog).toBeVisible();
    expect(openDialog.element().textContent ?? "").toContain("in 10m");
    expect(screen.getByTestId("live-pool").element().textContent ?? "").toContain("swe-short");

    // 30s stop expires on exact deadline without waiting for the next minute tick.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(screen.getByTestId("live-pool").element().textContent ?? "").not.toContain("swe-short");
    expect(screen.getByTestId("live-pool").element().textContent ?? "").toContain("swe-live");

    // Advance to the 8-minute mark without refreshing snapshots; Devin moves from 10m to 2m.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(7 * 60_000 + 30_000);
    });
    expect(openDialog.element().textContent ?? "").toContain("in 2m");
    expect(openDialog.element().textContent ?? "").not.toContain("in 10m");
    await expect
      .element(screen.getByRole("button", { name: /Devin Clock: 80% left.*2m/i }))
      .toBeVisible();
    expect(screen.getByTestId("live-pool").element().textContent ?? "").toContain("resets in 2m");
    expect(screen.getByTestId("live-composer").element().textContent ?? "").toContain(
      "resets in 2m",
    );
    // Unrelated non-Devin provider keeps static snapshot clock (still 10m).
    await expect
      .element(screen.getByRole("button", { name: /Other ACP: 60% left.*10m/i }))
      .toBeVisible();

    // Thread details tooltip also reflects 2m without refresh.
    const threadDailyLink = screen.getByTestId("live-thread").getByRole("link", {
      name: /Daily: 80% left/i,
    });
    await expect.element(threadDailyLink).toBeVisible();

    // Stale snapshot refresh must not reverse Devin's monotonic clock back to 10m.
    await screen.rerender(
      <RegistryContext.Provider value={registry}>
        <div data-testid="live-pool">
          <UsageLimitsSection
            selectedEnvironmentIds={null}
            hiddenProviders={new Set()}
            now={Date.parse(checkedAt) - 60_000}
          />
        </div>
        <div data-testid="live-composer">{composerItem.children}</div>
        <div data-testid="live-thread">
          <ThreadDetailsUsage
            providerInstanceId={devin.instanceId}
            providers={[devin]}
            sources={[]}
          />
        </div>
      </RegistryContext.Provider>,
    );
    expect(openDialog.element().textContent ?? "").toContain("in 2m");
    await userEvent.keyboard("{Escape}");

    // Advance past final 10m deadline so countdown clears cleanly.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2 * 60_000);
    });
    expect(screen.getByTestId("live-pool").element().textContent ?? "").not.toContain("swe-live");

    // With Devin filtered out in UsageLimitsSection alone, no recurring pooled minute subscriptions remain.
    try {
      await screen.rerender(
        <RegistryContext.Provider value={registry}>
          <UsageLimitsSection
            selectedEnvironmentIds={null}
            hiddenProviders={new Set(["devin"])}
            now={Date.parse(checkedAt)}
          />
        </RegistryContext.Provider>,
      );
      expect(activeMinuteSubscribers).toBe(0);
      const callsBefore = subscribeSpy.mock.calls.length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5 * 60_000);
      });
      expect(subscribeSpy.mock.calls.length).toBe(callsBefore);
      expect(activeMinuteSubscribers).toBe(0);
    } finally {
      subscribeSpy.mockRestore();
    }
  });

  it("resets popover email reveal state when switching accounts or replacing the active account email while keeping it across minute ticks", async () => {
    using _timers = fakeTimers({ now: Date.parse(checkedAt) });
    const in10m = new Date(Date.parse(checkedAt) + 10 * 60_000).toISOString();

    const makePresentations = (betaEmail: string) =>
      new Map([
        [
          EnvironmentId.make("desk"),
          {
            entry: { target: { label: "Desk" } },
            serverConfig: {
              providers: [
                managedDevin({
                  instanceId: "acpRegistry_reveal_a",
                  displayName: "Devin Alpha",
                  email: "alpha@example.com",
                  usageProviderKind: "devin",
                  windows: [devinDailyWindow(20, in10m)],
                }),
                managedDevin({
                  instanceId: "acpRegistry_reveal_b",
                  displayName: "Devin Beta",
                  email: betaEmail,
                  usageProviderKind: "devin",
                  windows: [devinDailyWindow(50, in10m)],
                }),
              ],
            },
          },
        ],
      ]);

    await using screen = await render(
      <UsageLimitsPooled
        presentations={makePresentations("beta@example.com")}
        now={Date.parse(checkedAt)}
      />,
    );

    const alphaTrigger = screen.getByRole("button", { name: /^Devin Alpha: 80% left/i });
    const betaTrigger = screen.getByRole("button", { name: /^Devin Beta: 50% left/i });

    (alphaTrigger.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    const dialog = page.getByRole("dialog");
    await expect.element(dialog).toBeVisible();
    expect(dialog.element().textContent ?? "").not.toContain("alpha@example.com");

    const revealToggle = dialog.getByRole("button", { name: "Toggle account email visibility" });
    await revealToggle.click();
    expect(dialog.element().textContent ?? "").toContain("alpha@example.com");

    // Ordinary minute tick keeps the revealed email visible on the same account.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(dialog.element().textContent ?? "").toContain("alpha@example.com");
    expect(dialog.element().textContent ?? "").toContain("in 9m");

    // Switching directly to Account B without closing must mask Account B's email.
    await userEvent.hover(betaTrigger);
    await expect.element(dialog.getByText("Devin Beta", { exact: true })).toBeVisible();
    await expect.element(dialog.getByText("Devin Alpha", { exact: true })).not.toBeInTheDocument();
    expect(dialog.element().textContent ?? "").not.toContain("alpha@example.com");
    expect(dialog.element().textContent ?? "").not.toContain("beta@example.com");

    // Reveal Account B, then replace Account B's email in place while keeping the popover open.
    const betaToggle = dialog.getByRole("button", { name: "Toggle account email visibility" });
    await expect.element(betaToggle).toBeVisible();
    await betaToggle.click();
    await expect.element(dialog.getByText("beta@example.com", { exact: true })).toBeVisible();

    await screen.rerender(
      <UsageLimitsPooled
        presentations={makePresentations("beta-updated@example.com")}
        now={Date.parse(checkedAt)}
      />,
    );
    expect(dialog.element().textContent ?? "").not.toContain("beta@example.com");
    expect(dialog.element().textContent ?? "").not.toContain("beta-updated@example.com");
    await userEvent.keyboard("{Escape}");
    await expect.element(dialog).not.toBeInTheDocument();
  });

  it("localizes French thread pace tooltips, long web pace descriptions, and validates nonempty catalog entries and placeholders across all 9 non-English locales including Swedish", async () => {
    using _timers = fakeTimers({ now: Date.parse(checkedAt) });
    const frTranslations = Object.fromEntries(
      Object.entries(fr).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
    );
    // 24h window with 12h left (50% of window left): 20% remaining -> ahead, 50% -> on, 85% -> under.
    const halfWindowReset = new Date(Date.parse(checkedAt) + 12 * 60 * 60_000).toISOString();
    const provider = managedDevin({
      instanceId: "acpRegistry_fr_pace",
      displayName: "Devin Pace",
      usageProviderKind: "devin",
      windows: [devinDailyWindow(80, halfWindowReset)],
    });

    await using screen = await render(
      <GTProvider locale="fr" translations={{ fr: frTranslations }}>
        <div>
          <div data-testid="fr-pace-pool">
            <UsageLimitsPooled
              presentations={deskPresentations([provider])}
              now={Date.parse(checkedAt)}
            />
          </div>
          <div data-testid="fr-pace-thread">
            <ThreadDetailsUsage
              providerInstanceId={provider.instanceId}
              providers={[provider]}
              sources={[]}
            />
          </div>
        </div>
      </GTProvider>,
    );

    try {
      const paceIcon = screen.getByTestId("fr-pace-pool").getByRole("img");
      await expect.element(paceIcon).toBeVisible();
      const iconLabel = paceIcon.element().getAttribute("aria-label") ?? "";
      expect(iconLabel.trim().length).toBeGreaterThan(0);
      expect(iconLabel).not.toContain("Ahead of pace");

      const threadRow = screen
        .getByTestId("fr-pace-thread")
        .getByRole("link", { name: /Quotidien/i });
      await expect.element(threadRow).toBeVisible();
      await userEvent.hover(threadRow);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
      });
      const tooltip = page.getByText(/En avance sur le rythme/);
      await expect.element(tooltip).toBeVisible();
      expect(tooltip.element().textContent ?? "").not.toContain("Ahead of pace");
      await userEvent.keyboard("{Escape}");
    } finally {
      await screen.rerender(<GTProvider locale="en" translations={{}} />);
    }

    const extractPlaceholders = (template: string) =>
      [...template.matchAll(/\{[a-zA-Z0-9_]+\}/g)].map((match) => match[0]).sort();
    const extractIcuPluralBranches = (template: string) => {
      const pluralStart = template.match(/\{([a-zA-Z0-9_]+),\s*plural,/);
      if (!pluralStart || pluralStart.index === undefined) return null;
      const startIndex = pluralStart.index;
      let blockDepth = 1;
      let blockEnd = startIndex + 1;
      while (blockEnd < template.length && blockDepth > 0) {
        if (template[blockEnd] === "{") blockDepth += 1;
        else if (template[blockEnd] === "}") blockDepth -= 1;
        blockEnd += 1;
      }
      const outerVars = extractPlaceholders(
        `${template.slice(0, startIndex)} ${template.slice(blockEnd)}`,
      );
      const branches: string[][] = [];
      let index = startIndex + pluralStart[0].length;
      const innerEnd = blockEnd - 1;
      while (index < innerEnd) {
        const nextBrace = template.indexOf("{", index);
        if (nextBrace < 0 || nextBrace >= innerEnd) break;
        let depth = 1;
        let cursor = nextBrace + 1;
        while (cursor < innerEnd && depth > 0) {
          if (template[cursor] === "{") depth += 1;
          else if (template[cursor] === "}") depth -= 1;
          cursor += 1;
        }
        branches.push(extractPlaceholders(template.slice(nextBrace + 1, cursor - 1)));
        index = cursor;
      }
      return { selector: pluralStart[1]!, outerVars, branches };
    };

    const enCatalog = en as Record<string, unknown>;
    const requiredKeys = [
      "0d2c1db7fa27153e",
      "522713f306fbe418",
      "d54b94665b443500",
      "1b503134018285f4",
      "a856dc3afb8272cb",
      "7ac52df3f6b0a072",
      "96ac6f028d358793",
      "a00e74aaa421c524",
      "1b16346722b65812",
      "e164fc7ee32dd6a4",
      "f017b7b86d1968e8",
      "07fdf12ac5b965fa",
      "0bd938825ffcf992",
      "e27d2cb964df5dd5",
      "42a2622893a6bced",
      "9e8db85a88bbfa4a",
      "69246abb2f659af2",
      "a3d040c4ef4fc6e9",
      "b16fdf56b16d99c9",
      "90f977e97ae8b6c6",
      "5434b97f68b55d8f",
      "4e518c48e00f45a9",
      "53e1b6487b5ddd6a",
      "59e6cdf357f52c19",
      "c0c3aa756405c1df",
      "a0cc19e60dd99851",
      "de07a4bd224fe977",
      "a73f6b5bfb4be420",
      "7c73aa1d718b4e93",
      "81e0d465eba22a6b",
      "5a1f6ddf63563c1a",
      "95e2083420602cd1",
      "cde2a4fd18e27557",
      "80813412d30e05f2",
      "339a8b9c91c17917",
      "b00abca6f215c94c",
      "e407cc274c656f2a",
      "391f43ef06ab0614",
      "c47ebef856c52c5f",
      "a01c358de99da345",
      "93b30237a69f3fc4",
      "ad0e59acc4b087f5",
      "d6961d3b4c9657da",
      "ade1cf4e2c1ff4b4",
      "f6116fcec2d2ea7f",
    ] as const;

    const allowedIdentical = new Set([
      "de:522713f306fbe418",
      "pt-BR:1b503134018285f4",
      "fr:69246abb2f659af2",
      "pt-BR:69246abb2f659af2",
      "sv:69246abb2f659af2",
      "de:391f43ef06ab0614",
      "es:391f43ef06ab0614",
      "fr:391f43ef06ab0614",
      "ja:391f43ef06ab0614",
      "ko:391f43ef06ab0614",
      "pt-BR:391f43ef06ab0614",
      "ru:391f43ef06ab0614",
      "sv:391f43ef06ab0614",
      "zh:391f43ef06ab0614",
    ]);

    const allNineCatalogs: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
      ["de", de],
      ["es", es],
      ["fr", fr],
      ["ja", ja],
      ["ko", ko],
      ["pt-BR", ptBR],
      ["ru", ru],
      ["sv", sv],
      ["zh", zh],
    ];

    for (const key of requiredKeys) {
      const english = enCatalog[key];
      expect(typeof english, `en ${key} missing`).toBe("string");
      expect((english as string).trim().length, `en ${key} empty`).toBeGreaterThan(0);
      const enPlural = extractIcuPluralBranches(english as string);
      const expectedVars = extractPlaceholders(english as string);
      for (const [locale, catalog] of allNineCatalogs) {
        const localized = catalog[key];
        expect(typeof localized, `${locale} ${key} missing`).toBe("string");
        expect((localized as string).trim().length, `${locale} ${key} empty`).toBeGreaterThan(0);
        if (enPlural) {
          const locPlural = extractIcuPluralBranches(localized as string);
          expect(locPlural?.selector, `${locale} ${key} plural selector`).toBe(enPlural.selector);
          expect(locPlural?.outerVars, `${locale} ${key} outer placeholders`).toEqual(
            enPlural.outerVars,
          );
          expect(
            locPlural?.branches.length ?? 0,
            `${locale} ${key} plural branches`,
          ).toBeGreaterThan(0);
          const expectedBranchVars = enPlural.branches[0]!;
          for (const branchVars of locPlural!.branches) {
            expect(branchVars, `${locale} ${key} plural branch vars`).toEqual(expectedBranchVars);
          }
        } else {
          expect(extractPlaceholders(localized as string), `${locale} ${key} placeholders`).toEqual(
            expectedVars,
          );
        }
        if (!allowedIdentical.has(`${locale}:${key}`)) {
          expect(localized, `${locale} ${key} untranslated`).not.toBe(english);
        }
      }
    }
  });

  it("masks mixed-source Devin filenames across provider filters with per-selected-environment isolation", async () => {
    using _timers = fakeTimers({ now: Date.parse(checkedAt) });
    const deskId = EnvironmentId.make("desk-mixed");
    const laptopId = EnvironmentId.make("laptop-other");
    const registry = AtomRegistry.make();
    registry.set(
      presentationsAtom.current!,
      new Map([
        [
          deskId,
          {
            entry: { target: { label: "Desk" } },
            serverConfig: {
              providers: [],
              usageLimitSources: [
                {
                  id: UsageLimitSourceId.make("mixed-hub"),
                  kind: "cliproxy" as const,
                  label: "CLI Proxy",
                  checkedAt,
                  error:
                    "Upstream error reading private · opaque:id.json while probing env-b-secret.json.",
                  accounts: [
                    {
                      id: "private · opaque:id.json",
                      driver: ProviderDriverKind.make("acpRegistry"),
                      usageProviderKind: "devin" as const,
                      usageLimits: {
                        checkedAt,
                        windows: [devinDailyWindow(40)],
                      },
                    },
                    {
                      id: "generic-acp.json",
                      driver: ProviderDriverKind.make("acpRegistry"),
                      usageLimits: {
                        checkedAt,
                        windows: [
                          {
                            id: "acp-session",
                            kind: "session" as const,
                            label: "Session",
                            usedPercent: 25,
                            resetsAt: dailyResetsAt,
                          },
                        ],
                      },
                    },
                  ],
                },
              ],
            },
          },
        ],
        [
          laptopId,
          {
            entry: { target: { label: "Laptop" } },
            serverConfig: {
              providers: [],
              usageLimitSources: [
                {
                  id: UsageLimitSourceId.make("laptop-hub"),
                  kind: "cliproxy" as const,
                  label: "Laptop Hub",
                  checkedAt,
                  accounts: [
                    {
                      id: "env-b-secret.json",
                      driver: ProviderDriverKind.make("acpRegistry"),
                      usageProviderKind: "devin" as const,
                      usageLimits: {
                        checkedAt,
                        windows: [devinDailyWindow(30)],
                      },
                    },
                  ],
                },
              ],
            },
          },
        ],
      ]),
    );

    const deskOnly = new Set<EnvironmentId>([deskId]);
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <UsageLimitsSection
          selectedEnvironmentIds={deskOnly}
          hiddenProviders={new Set<UsageProviderKind>(["devin"])}
          now={Date.parse(checkedAt)}
        />
      </RegistryContext.Provider>,
    );

    await expect.element(screen.getByRole("button", { name: /75% left/i })).toBeVisible();
    expect(screen.getByRole("button", { name: /60% left/i }).query()).toBeNull();
    const hiddenDevinText = screen.container.textContent ?? "";
    expect(hiddenDevinText).toContain("CLI Proxy:");
    expect(hiddenDevinText).not.toContain("private · opaque:id.json");
    expect(hiddenDevinText).not.toContain("private · opaque:id");
    expect(hiddenDevinText).toContain("env-b-secret.json");

    await screen.rerender(
      <RegistryContext.Provider value={registry}>
        <UsageLimitsSection
          selectedEnvironmentIds={null}
          hiddenProviders={new Set<UsageProviderKind>(["devin"])}
          now={Date.parse(checkedAt)}
        />
      </RegistryContext.Provider>,
    );
    const bothEnvsText = screen.container.textContent ?? "";
    expect(bothEnvsText).not.toContain("private · opaque:id.json");
    expect(bothEnvsText).not.toContain("env-b-secret.json");

    await screen.rerender(
      <RegistryContext.Provider value={registry}>
        <UsageLimitsSection
          selectedEnvironmentIds={deskOnly}
          hiddenProviders={new Set<UsageProviderKind>()}
          now={Date.parse(checkedAt)}
        />
      </RegistryContext.Provider>,
    );
    await expect.element(screen.getByRole("button", { name: /75% left/i })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: /60% left/i })).toBeVisible();
    expect(screen.container.textContent ?? "").not.toContain("private · opaque:id.json");

    await screen.rerender(
      <RegistryContext.Provider value={registry}>
        <UsageLimitsSection
          selectedEnvironmentIds={deskOnly}
          hiddenProviders={new Set<UsageProviderKind>(["devin", "acpRegistry"])}
          now={Date.parse(checkedAt)}
        />
      </RegistryContext.Provider>,
    );
    expect(screen.container.textContent ?? "").not.toContain("CLI Proxy:");
    expect(screen.getByRole("button", { name: /% left/i }).query()).toBeNull();
  });

  it("masks cross-source linked filenames and parenthesized short stems while preserving ordinary prose", async () => {
    using _timers = fakeTimers({ now: Date.parse(checkedAt) });
    const presentations = new Map([
      [
        EnvironmentId.make("desk-cross"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [],
            usageLimitSources: [
              {
                id: UsageLimitSourceId.make("hub-one"),
                kind: "cliproxy" as const,
                label: "Hub One",
                checkedAt,
                accounts: [
                  {
                    id: "private · opaque:id.json",
                    driver: ProviderDriverKind.make("acpRegistry"),
                    usageProviderKind: "devin" as const,
                    usageLimits: { checkedAt, windows: [devinDailyWindow(20)] },
                  },
                  {
                    id: "alice.json",
                    driver: ProviderDriverKind.make("acpRegistry"),
                    usageProviderKind: "devin" as const,
                    usageLimits: { checkedAt, windows: [devinDailyWindow(25)] },
                  },
                  {
                    id: "a.json",
                    driver: ProviderDriverKind.make("acpRegistry"),
                    usageProviderKind: "devin" as const,
                    usageLimits: { checkedAt, windows: [devinDailyWindow(30)] },
                  },
                  {
                    id: "rate.json",
                    driver: ProviderDriverKind.make("acpRegistry"),
                    usageProviderKind: "devin" as const,
                    usageLimits: { checkedAt, windows: [devinDailyWindow(35)] },
                  },
                  {
                    id: "account.json",
                    driver: ProviderDriverKind.make("acpRegistry"),
                    usageProviderKind: "devin" as const,
                    usageLimits: { checkedAt, windows: [devinDailyWindow(40)] },
                  },
                  {
                    id: "limits.json",
                    driver: ProviderDriverKind.make("acpRegistry"),
                    usageProviderKind: "devin" as const,
                    usageLimits: { checkedAt, windows: [devinDailyWindow(45)] },
                  },
                  {
                    id: "server.json",
                    driver: ProviderDriverKind.make("acpRegistry"),
                    usageProviderKind: "devin" as const,
                    usageLimits: { checkedAt, windows: [devinDailyWindow(50)] },
                  },
                  {
                    id: "network.json",
                    driver: ProviderDriverKind.make("acpRegistry"),
                    usageProviderKind: "devin" as const,
                    usageLimits: { checkedAt, windows: [devinDailyWindow(55)] },
                  },
                ],
              },
              {
                id: UsageLimitSourceId.make("hub-two"),
                kind: "cliproxy" as const,
                label: "Hub Two",
                checkedAt,
                accounts: [
                  {
                    id: "second-failed.json",
                    driver: ProviderDriverKind.make("acpRegistry"),
                    usageProviderKind: "devin" as const,
                    usageLimits: {
                      checkedAt,
                      windows: [],
                      unavailable: {
                        reason: "probeFailed" as const,
                        message:
                          "503 while reading private · opaque:id.json, private · opaque%3Aid.json, and reading alice (permission denied). Check the account rate. Cannot read limits for this account. Retry a moment later while reading a response on server network for rate.json.",
                      },
                    },
                  },
                ],
              },
            ],
          },
        },
      ],
    ]);

    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
    );

    const text = screen.container.textContent ?? "";
    expect(text).toContain("Hub Two · Devin:");
    expect(text).not.toContain("private · opaque:id");
    expect(text).not.toContain("private · opaque%3Aid");
    expect(text).not.toContain("reading alice");
    expect(text).toContain("reading •••••• (permission denied).");
    expect(text).toContain("Check the account rate.");
    expect(text).toContain("Cannot read limits for this account.");
    expect(text).toContain("Retry a moment later");
    expect(text).toContain("reading a response");
    expect(text).toContain("server network");
    expect(text).not.toContain("rate.json");
    expect(text).toContain("for ••••••.");
  });

  it("allocates unique final qualified aliases for anonymous linked failures with an active stop and healthy siblings", async () => {
    using _timers = fakeTimers({ now: Date.parse(checkedAt) });
    await using _viewport = await setViewport(480, 900);
    const in10m = new Date(Date.parse(checkedAt) + 10 * 60_000).toISOString();

    const buildStopCollision = (swapped: boolean) => {
      const pureFailed = {
        id: "anon-a.json",
        driver: ProviderDriverKind.make("acpRegistry"),
        usageProviderKind: "devin" as const,
        usageLimits: {
          checkedAt,
          windows: [],
          unavailable: { reason: "probeFailed" as const, message: "503" },
        },
      };
      const stopFailed = {
        id: "anon-b.json",
        driver: ProviderDriverKind.make("acpRegistry"),
        usageProviderKind: "devin" as const,
        usageLimits: {
          checkedAt,
          windows: [devinRateLimitWindow({ resetsAt: in10m, modelIds: ["swe-stop"] })],
          unavailable: { reason: "probeFailed" as const, message: "503" },
        },
      };
      return new Map([
        [
          EnvironmentId.make("desk-hub"),
          {
            entry: { target: { label: "Desk" } },
            serverConfig: {
              providers: [],
              usageLimitSources: [
                {
                  id: UsageLimitSourceId.make("hub"),
                  kind: "cliproxy" as const,
                  label: "CLI Proxy",
                  checkedAt,
                  accounts: swapped ? [stopFailed, pureFailed] : [pureFailed, stopFailed],
                },
              ],
            },
          },
        ],
      ]);
    };

    await using screen = await render(
      <UsageLimitsPooled presentations={buildStopCollision(false)} now={Date.parse(checkedAt)} />,
    );

    const assertStopCollision = () => {
      const text = screen.container.textContent ?? "";
      expect(text).toContain("CLI Proxy · Devin (1): 503");
      expect(text).toContain("CLI Proxy · Devin (2): 503");
      expect(text).not.toContain("CLI Proxy · Devin: 503");
      const statusParagraph = Array.from(screen.container.querySelectorAll("p")).find(
        (paragraph) => {
          const content = paragraph.textContent ?? "";
          return (
            content.includes("Devin (2)") &&
            content.includes("swe-stop") &&
            !content.includes("CLI Proxy · Devin (2): 503")
          );
        },
      );
      expect(statusParagraph).toBeDefined();
      expect(text.match(/CLI Proxy · Devin \(1\): 503/g)?.length).toBe(1);
      expect(text.match(/CLI Proxy · Devin \(2\): 503/g)?.length).toBe(1);
    };

    assertStopCollision();
    await screen.rerender(
      <UsageLimitsPooled presentations={buildStopCollision(true)} now={Date.parse(checkedAt)} />,
    );
    assertStopCollision();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10 * 60_000);
    });
    const afterExpiry = screen.container.textContent ?? "";
    expect(afterExpiry).not.toContain("swe-stop");
    expect(afterExpiry).toContain("CLI Proxy · Devin (1): 503");
    expect(afterExpiry).toContain("CLI Proxy · Devin (2): 503");
    expect(afterExpiry).not.toContain("CLI Proxy · Devin: 503");

    const buildHealthyAndFailed = (swapped: boolean) => {
      const failed = {
        id: "anon-a.json",
        driver: ProviderDriverKind.make("acpRegistry"),
        usageProviderKind: "devin" as const,
        usageLimits: {
          checkedAt,
          windows: [],
          unavailable: { reason: "probeFailed" as const, message: "503" },
        },
      };
      const healthy = {
        id: "anon-b.json",
        driver: ProviderDriverKind.make("acpRegistry"),
        usageProviderKind: "devin" as const,
        usageLimits: {
          checkedAt,
          windows: [devinDailyWindow(40)],
        },
      };
      return new Map([
        [
          EnvironmentId.make("desk-hub"),
          {
            entry: { target: { label: "Desk" } },
            serverConfig: {
              providers: [],
              usageLimitSources: [
                {
                  id: UsageLimitSourceId.make("hub"),
                  kind: "cliproxy" as const,
                  label: "CLI Proxy",
                  checkedAt,
                  accounts: swapped ? [healthy, failed] : [failed, healthy],
                },
              ],
            },
          },
        ],
      ]);
    };

    await screen.rerender(
      <UsageLimitsPooled
        presentations={buildHealthyAndFailed(false)}
        now={Date.parse(checkedAt)}
      />,
    );
    const cleanMeter = screen.getByRole("button", { name: /^Devin: 60% left.*Daily$/i });
    await expect.element(cleanMeter).toBeVisible();
    expect(screen.container.textContent ?? "").toContain("CLI Proxy · Devin: 503");
    (cleanMeter.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    const cleanDialog = page.getByRole("dialog");
    await expect.element(cleanDialog).toBeVisible();
    expect(cleanDialog.element().textContent ?? "").toContain("CLI Proxy");
    await userEvent.keyboard("{Escape}");

    const in20m = new Date(Date.parse(checkedAt) + 20 * 60_000).toISOString();
    const buildCombinedThree = (swapped: boolean) => {
      const pureFailed = {
        id: "anon-a.json",
        driver: ProviderDriverKind.make("acpRegistry"),
        usageProviderKind: "devin" as const,
        usageLimits: {
          checkedAt,
          windows: [],
          unavailable: { reason: "probeFailed" as const, message: "503" },
        },
      };
      const stopFailed = {
        id: "anon-b.json",
        driver: ProviderDriverKind.make("acpRegistry"),
        usageProviderKind: "devin" as const,
        usageLimits: {
          checkedAt,
          windows: [devinRateLimitWindow({ resetsAt: in20m, modelIds: ["swe-stop"] })],
          unavailable: { reason: "probeFailed" as const, message: "503" },
        },
      };
      const readableSibling = {
        id: "anon-c.json",
        driver: ProviderDriverKind.make("acpRegistry"),
        usageProviderKind: "devin" as const,
        usageLimits: {
          checkedAt,
          windows: [devinDailyWindow(40)],
        },
      };
      return new Map([
        [
          EnvironmentId.make("desk-hub"),
          {
            entry: { target: { label: "Desk" } },
            serverConfig: {
              providers: [],
              usageLimitSources: [
                {
                  id: UsageLimitSourceId.make("hub"),
                  kind: "cliproxy" as const,
                  label: "CLI Proxy",
                  checkedAt,
                  accounts: swapped
                    ? [readableSibling, stopFailed, pureFailed]
                    : [pureFailed, stopFailed, readableSibling],
                },
              ],
            },
          },
        ],
      ]);
    };

    await screen.rerender(
      <UsageLimitsPooled
        presentations={buildCombinedThree(true)}
        now={Date.parse(checkedAt) + 10 * 60_000}
      />,
    );
    const siblingMeter = screen.getByRole("button", {
      name: /^Devin \(3\): 60% left.*Daily$/i,
    });
    await expect.element(siblingMeter).toBeVisible();
    const combinedText = screen.container.textContent ?? "";
    expect(combinedText).toContain("CLI Proxy · Devin (1): 503");
    expect(combinedText).toContain("CLI Proxy · Devin (2): 503");
    expect(combinedText).not.toContain("CLI Proxy · Devin: 503");
    const combinedStatusParagraph = Array.from(screen.container.querySelectorAll("p")).find(
      (paragraph) => {
        const content = paragraph.textContent ?? "";
        return (
          content.includes("Devin (2)") &&
          content.includes("swe-stop") &&
          !content.includes("CLI Proxy · Devin (2): 503")
        );
      },
    );
    expect(combinedStatusParagraph).toBeDefined();
    (siblingMeter.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    const siblingDialog = page.getByRole("dialog");
    await expect.element(siblingDialog).toBeVisible();
    expect(siblingDialog.element().textContent ?? "").toContain("Devin (3)");
    expect(siblingDialog.element().textContent ?? "").toContain("CLI Proxy");
    await userEvent.keyboard("{Escape}");
  });

  it("masks canonical devin-source workspace headings and report-only/generic pooled and thread diagnostics across visible and hidden Devin filters", async () => {
    using _timers = fakeTimers({ now: Date.parse(checkedAt) });
    const devinProvider = managedDevin({
      instanceId: "acpRegistry_devin_src",
      displayName: "Devin",
      usageProviderKind: "devin",
      windows: [devinDailyWindow(15)],
    });
    const devinSource: UsageLimitSourceSnapshots = [
      {
        id: UsageLimitSourceId.make("devin"),
        kind: "cliproxy",
        label: "Office · West",
        checkedAt,
        accounts: [
          {
            id: "private-secret.json",
            workspaceId: "ws-1",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            usageLimits: {
              checkedAt,
              windows: [devinDailyWindow(20)],
              resetCredits: { availableCount: 1, nextCreditId: "cred-ws-1" },
            },
          },
          {
            id: "private · opaque:id.json",
            workspaceId: "ws-2",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            usageLimits: { checkedAt, windows: [devinDailyWindow(30)] },
          },
          {
            id: "private · opaque%3Aid.json",
            workspaceId: "ws-3",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            usageLimits: { checkedAt, windows: [devinDailyWindow(40)] },
          },
          {
            id: "private.mid.dot.json",
            workspaceId: "ws-4",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            usageLimits: { checkedAt, windows: [devinDailyWindow(50)] },
          },
          {
            id: "plain-no-ws.json",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            usageLimits: { checkedAt, windows: [devinDailyWindow(60)] },
          },
          {
            id: "alice@example.com",
            workspaceId: "ws-5",
            email: "alice@example.com",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            usageLimits: { checkedAt, windows: [devinDailyWindow(70)] },
          },
        ],
      },
    ];

    // Single-account report-only compatibility (no sources passed) with source ID "devin" + workspace.
    const singleReport: UsageLimitsReport = {
      createdAt: checkedAt,
      notices: [],
      accounts: [
        {
          id: "devin:private-secret.json:ws-1",
          driver: ProviderDriverKind.make("acpRegistry"),
          usageProviderKind: "devin",
          label: "Office · West · private-secret",
          limits: {
            checkedAt,
            windows: [],
            unavailable: {
              reason: "probeFailed",
              message: "503 reading private-secret.json in ws-1.",
            },
          },
        },
      ],
    };
    const singleItem = usageLimitsBannerItem(
      "usage-limits:devin-src-single",
      singleReport,
      EnvironmentId.make("env-a"),
      () => {},
    );
    await using screen = await render(
      <div>
        <div data-testid="devin-src-single-desc">{singleItem.description}</div>
        <div data-testid="devin-src-single-body">{singleItem.children}</div>
      </div>,
    );
    const singleDescText = screen.getByTestId("devin-src-single-desc").element().textContent ?? "";
    const singleBodyText = screen.getByTestId("devin-src-single-body").element().textContent ?? "";
    expect(singleDescText).toContain("Office · West");
    expect(singleDescText).not.toContain("private-secret");
    expect(singleBodyText).toContain("503 reading");
    expect(singleBodyText).toContain("in ws-1.");
    expect(singleBodyText).not.toContain("private-secret");

    // Multi-account real collected report + legacy prefix + unmatched-label workspace report-only diagnostics.
    const collected = collectProviderUsageLimits(
      devinProvider.instanceId,
      [devinProvider],
      devinSource,
      Date.parse(checkedAt),
    );
    expect(collected).not.toBeNull();
    const multiReport: UsageLimitsReport = {
      ...collected!,
      accounts: [
        ...collected!.accounts,
        {
          id: "devin:legacy-hub:legacy-secret.json:ws-old",
          driver: ProviderDriverKind.make("acpRegistry"),
          usageProviderKind: "devin",
          label: "CLI Proxy · legacy-secret",
          limits: {
            checkedAt,
            windows: [],
            unavailable: {
              reason: "probeFailed",
              message: "502 reading legacy-secret.json for ws-old.",
            },
          },
        },
        {
          id: "devin:unmatched-secret.json:ws-unmatched",
          driver: ProviderDriverKind.make("acpRegistry"),
          usageProviderKind: "devin",
          label: "Office · West · Team Lead",
          limits: {
            checkedAt,
            windows: [],
            unavailable: {
              reason: "probeFailed",
              message: "504 reading unmatched-secret.json in ws-unmatched.",
            },
          },
        },
      ],
    };
    const snapshotBefore = multiReport.accounts.map((account) => ({
      id: account.id,
      resetCreditInput: account.resetCreditInput,
    }));
    expect(
      multiReport.accounts.find((account) => account.id === "devin:private-secret.json:ws-1")
        ?.resetCreditInput,
    ).toEqual({
      sourceId: UsageLimitSourceId.make("devin"),
      accountId: "private-secret.json",
      creditId: "cred-ws-1",
    });

    const multiItem = usageLimitsBannerItem(
      "usage-limits:devin-src-multi",
      multiReport,
      EnvironmentId.make("env-a"),
      () => {},
    );
    await screen.rerender(<div data-testid="devin-src-composer">{multiItem.children}</div>);
    const composerText = screen.getByTestId("devin-src-composer").element().textContent ?? "";
    expect(composerText).toContain("Devin · Office · West (1)");
    expect(composerText).toContain("Devin · Office · West (2)");
    expect(composerText).toContain("Devin · Office · West · Team Lead");
    expect(composerText).toContain("Devin · CLI Proxy");
    expect(composerText).toContain("in ws-unmatched.");
    expect(composerText).toContain("for ws-old.");
    expect(composerText).not.toContain("private-secret");
    expect(composerText).not.toContain("private · opaque:id");
    expect(composerText).not.toContain("private · opaque%3Aid");
    expect(composerText).not.toContain("private.mid.dot");
    expect(composerText).not.toContain("plain-no-ws");
    expect(composerText).not.toContain("legacy-secret");
    expect(composerText).not.toContain("unmatched-secret");
    expect(composerText).not.toContain("alice@example.com");
    await expect
      .element(screen.getByRole("button", { name: "Toggle account label visibility" }))
      .toBeVisible();
    expect(
      multiReport.accounts.map((account) => ({
        id: account.id,
        resetCreditInput: account.resetCreditInput,
      })),
    ).toEqual(snapshotBefore);

    // Pooled view + ThreadDetailsUsage: generic managed diagnostics masked with Devin visible and hidden.
    const envA = EnvironmentId.make("env-a");
    const envB = EnvironmentId.make("env-b");
    const genericFailA: ServerProvider = {
      instanceId: ProviderInstanceId.make("acpRegistry_gen_a"),
      driver: ProviderDriverKind.make("acpRegistry"),
      usageProviderKind: "acpRegistry",
      displayName: "Generic ACP",
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt,
      models: [],
      slashCommands: [],
      skills: [],
      usageLimits: {
        checkedAt,
        windows: [],
        unavailable: {
          reason: "probeFailed",
          message:
            "Generic 503 reading private · opaque:id.json and private · opaque%3Aid.json near env-b-secret.json.",
        },
      },
    };
    const genericFailB: ServerProvider = {
      ...genericFailA,
      instanceId: ProviderInstanceId.make("acpRegistry_gen_b"),
      usageLimits: {
        checkedAt,
        windows: [],
        unavailable: {
          reason: "probeFailed",
          message:
            "Generic 503 reading private-secret.json and private.mid.dot.json near env-b-secret.json.",
        },
      },
    };
    const unsupportedGeneric: ServerProvider = {
      ...genericFailA,
      instanceId: ProviderInstanceId.make("acpRegistry_gen_unsupported"),
      displayName: "Unsupported ACP",
      usageLimits: {
        checkedAt,
        windows: [],
        unavailable: { reason: "unsupported", message: "Unsupported reading private-secret.json." },
      },
    };
    const healthyGeneric: ServerProvider = {
      ...genericFailA,
      instanceId: ProviderInstanceId.make("acpRegistry_gen_healthy"),
      displayName: "Healthy ACP",
      usageLimits: {
        checkedAt,
        windows: [
          {
            id: "acp-session",
            kind: "session",
            label: "Session",
            usedPercent: 30,
            resetsAt: new Date(Date.parse(checkedAt) + 2 * 3_600_000).toISOString(),
          },
        ],
      },
    };
    const envASources: UsageLimitSourceSnapshots = [
      {
        ...devinSource[0]!,
        accounts: [
          ...devinSource[0]!.accounts,
          {
            id: "linked-generic.json",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "acpRegistry",
            usageLimits: {
              checkedAt,
              windows: [],
              unavailable: {
                reason: "probeFailed",
                message: "Linked generic error should stay suppressed.",
              },
            },
          },
        ],
      },
    ];
    const registry = AtomRegistry.make();
    registry.set(
      presentationsAtom.current!,
      new Map([
        [
          envA,
          {
            entry: { target: { label: "Env A" } },
            serverConfig: {
              providers: [genericFailA, genericFailB, unsupportedGeneric, healthyGeneric],
              usageLimitSources: envASources,
            },
          },
        ],
        [
          envB,
          {
            entry: { target: { label: "Env B" } },
            serverConfig: {
              providers: [],
              usageLimitSources: [
                {
                  id: UsageLimitSourceId.make("hub-b"),
                  kind: "cliproxy",
                  label: "Hub B",
                  checkedAt,
                  accounts: [
                    {
                      id: "env-b-secret.json",
                      driver: ProviderDriverKind.make("acpRegistry"),
                      usageProviderKind: "devin",
                      usageLimits: { checkedAt, windows: [devinDailyWindow(10)] },
                    },
                  ],
                },
              ],
            },
          },
        ],
      ]),
    );

    const assertPooledGeneric = (text: string) => {
      expect(
        text.match(/Generic ACP: Generic 503 reading .*? near env-b-secret\.json\./g),
      ).toHaveLength(2);
      expect(text).toContain("Healthy ACP");
      expect(text).toContain("70%");
      expect(text).not.toContain("private · opaque:id");
      expect(text).not.toContain("private · opaque%3Aid");
      expect(text).not.toContain("private-secret");
      expect(text).not.toContain("private.mid.dot");
      expect(text).not.toContain("Unsupported ACP");
      expect(text).not.toContain("Linked generic error should stay suppressed.");
    };

    await screen.rerender(
      <RegistryContext.Provider value={registry}>
        <UsageLimitsSection
          selectedEnvironmentIds={new Set([envA])}
          hiddenProviders={new Set()}
          now={Date.parse(checkedAt)}
        />
      </RegistryContext.Provider>,
    );
    assertPooledGeneric(screen.container.textContent ?? "");

    await screen.rerender(
      <RegistryContext.Provider value={registry}>
        <UsageLimitsSection
          selectedEnvironmentIds={new Set([envA])}
          hiddenProviders={new Set(["devin"])}
          now={Date.parse(checkedAt)}
        />
      </RegistryContext.Provider>,
    );
    assertPooledGeneric(screen.container.textContent ?? "");

    await screen.rerender(
      <div>
        <div data-testid="generic-thread-fail">
          <ThreadDetailsUsage
            providerInstanceId={genericFailA.instanceId}
            providers={[genericFailA, healthyGeneric]}
            sources={envASources}
          />
        </div>
        <div data-testid="generic-thread-healthy">
          <ThreadDetailsUsage
            providerInstanceId={healthyGeneric.instanceId}
            providers={[genericFailA, healthyGeneric]}
            sources={envASources}
          />
        </div>
      </div>,
    );
    const genericLink = screen.getByTestId("generic-thread-fail").getByRole("link", {
      name: /Limits: Generic 503 reading .* near env-b-secret\.json\./,
    });
    await expect.element(genericLink).toBeVisible();
    const genericAria = genericLink.element().getAttribute("aria-label") ?? "";
    expect(genericAria).not.toContain("private · opaque:id");
    expect(genericAria).not.toContain("private · opaque%3Aid");
    (genericLink.element() as HTMLElement).focus();
    const genericTip = page.getByText(/Generic 503 reading .* near env-b-secret\.json\./).last();
    await expect.element(genericTip).toBeVisible();
    const genericTipText = genericTip.element().textContent ?? "";
    expect(genericTipText).not.toContain("private · opaque:id");
    expect(genericTipText).not.toContain("private · opaque%3Aid");
    await userEvent.keyboard("{Escape}");
    await expect.element(genericTip).not.toBeInTheDocument();

    const healthyText = screen.getByTestId("generic-thread-healthy").element().textContent ?? "";
    expect(healthyText).toContain("Session");
    expect(healthyText).toContain("70%");
    expect(healthyText).not.toContain("Unavailable");
  });

  it("preserves workspace-matching headings and masks structural filenames across canonical, historical, escaped, composite, raw-colon, and email reports with and without original sources", async () => {
    using _timers = fakeTimers({ now: Date.parse(checkedAt) });
    const envA = EnvironmentId.make("env-a");

    // Single-account report-only compatibility where label ends with the workspace name.
    const singleWorkspaceReport: UsageLimitsReport = {
      createdAt: checkedAt,
      notices: [],
      accounts: [
        {
          id: "devin:private-secret.json:work",
          driver: ProviderDriverKind.make("acpRegistry"),
          usageProviderKind: "devin",
          label: "Office · Work",
          limits: {
            checkedAt,
            windows: [],
            unavailable: {
              reason: "probeFailed",
              message: "503 reading private-secret.json (private-secret) in work.",
            },
          },
        },
      ],
    };
    const singleItem = usageLimitsBannerItem(
      "usage-limits:workspace-match-single",
      singleWorkspaceReport,
      envA,
      () => {},
    );
    await using screen = await render(
      <div>
        <div data-testid="ws-single-desc">{singleItem.description}</div>
        <div data-testid="ws-single-body">{singleItem.children}</div>
      </div>,
    );
    const singleDescText = screen.getByTestId("ws-single-desc").element().textContent ?? "";
    const singleBodyText = screen.getByTestId("ws-single-body").element().textContent ?? "";
    expect(singleDescText).toContain("Devin · Office · Work");
    expect(singleDescText).not.toContain("private-secret");
    expect(singleBodyText).toContain("503 reading");
    expect(singleBodyText).toContain("in work.");
    expect(singleBodyText).not.toContain("private-secret");

    // Real collected report with source label "Office · Work" and workspaceId "work".
    const devinProvider = managedDevin({
      instanceId: "acpRegistry_ws_match",
      displayName: "Devin",
      usageProviderKind: "devin",
      windows: [devinDailyWindow(15)],
    });
    const workspaceSources: UsageLimitSourceSnapshots = [
      {
        id: UsageLimitSourceId.make("devin"),
        kind: "cliproxy",
        label: "Office · Work",
        checkedAt,
        accounts: [
          {
            id: "private-secret.json",
            workspaceId: "work",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            usageLimits: {
              checkedAt,
              windows: [devinDailyWindow(20)],
              resetCredits: { availableCount: 1, nextCreditId: "cred-work-1" },
            },
          },
          {
            id: "private · mid.json",
            workspaceId: "work",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            usageLimits: { checkedAt, windows: [devinDailyWindow(25)] },
          },
          {
            id: "private · opaque:id.json",
            workspaceId: "work",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            usageLimits: { checkedAt, windows: [devinDailyWindow(30)] },
          },
          {
            id: "private · opaque%3Aid.json",
            workspaceId: "work",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            usageLimits: { checkedAt, windows: [devinDailyWindow(35)] },
          },
          {
            id: "alice@example.com",
            workspaceId: "work",
            email: "alice@example.com",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            usageLimits: { checkedAt, windows: [devinDailyWindow(40)] },
          },
        ],
      },
      {
        id: UsageLimitSourceId.make("source:east"),
        kind: "cliproxy",
        label: "East · Work",
        checkedAt,
        accounts: [
          {
            id: "colon-src-secret.json",
            workspaceId: "work",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            usageLimits: { checkedAt, windows: [devinDailyWindow(45)] },
          },
        ],
      },
    ];
    const collected = collectProviderUsageLimits(
      devinProvider.instanceId,
      [devinProvider],
      workspaceSources,
      Date.parse(checkedAt),
    );
    expect(collected).not.toBeNull();

    const makeDiagAccount = (
      id: string,
      label: string,
      message: string,
    ): UsageLimitsReport["accounts"][number] => ({
      id,
      driver: ProviderDriverKind.make("acpRegistry"),
      usageProviderKind: "devin",
      label,
      limits: {
        checkedAt,
        windows: [],
        unavailable: { reason: "probeFailed", message },
      },
    });
    const collectedBeforeSnapshot = collected!.accounts.map((account) => ({
      id: account.id,
      resetCreditInput: account.resetCreditInput,
    }));
    expect(
      collected!.accounts.find((account) => account.id === "devin:private-secret.json:work")
        ?.resetCreditInput,
    ).toEqual({
      sourceId: UsageLimitSourceId.make("devin"),
      accountId: "private-secret.json",
      creditId: "cred-work-1",
    });

    const diagnosticReport: UsageLimitsReport = {
      createdAt: checkedAt,
      notices: [],
      accounts: [
        makeDiagAccount(
          "devin:private-secret.json:work",
          "Office · Work",
          "503 reading private-secret.json and private-secret in work.",
        ),
        makeDiagAccount(
          "devin:private · mid.json:work",
          "Office · Work",
          "503 reading private · mid.json and private · mid in work.",
        ),
        makeDiagAccount(
          "devin:private · opaque%3Aid.json:work",
          "Office · Work",
          "503 reading private · opaque:id.json and private · opaque:id in work.",
        ),
        makeDiagAccount(
          "devin:private · opaque%253Aid.json:work",
          "Office · Work",
          "503 reading private · opaque%3Aid.json and private · opaque%3Aid in work.",
        ),
        makeDiagAccount(
          "devin:private:raw.json:work",
          "Office · Work",
          "503 reading private:raw.json and private:raw in work.",
        ),
        makeDiagAccount(
          "devin:opaque-stem:work",
          "Office · Work",
          "503 reading opaque-stem in work.",
        ),
        makeDiagAccount(
          "devin:alice@example.com:work",
          "Office · Work · alice@example.com",
          "503 for alice@example.com in work.",
        ),
        makeDiagAccount(
          "hub:hub-secret.json:work",
          "Hub · Work",
          "503 reading hub-secret.json and hub-secret in work.",
        ),
        makeDiagAccount(
          "source%3Aeast:colon-src-secret.json:work",
          "East · Work",
          "503 reading colon-src-secret.json and colon-src-secret in work.",
        ),
        makeDiagAccount(
          "hub:private · opaque:legacy.json:work",
          "Hub · Work",
          "503 reading private · opaque:legacy.json and private · opaque:legacy in work.",
        ),
        makeDiagAccount(
          "hub:safe-control.json:work",
          "Office · Team Lead",
          "503 reading safe-control.json in work.",
        ),
        makeDiagAccount(
          "devin:hub:prefixed-secret.json:work",
          "Prefixed · Work",
          "503 reading prefixed-secret.json and prefixed-secret in work.",
        ),
        makeDiagAccount(
          "devin:devin:double-devin-secret.json:work",
          "Double · Work",
          "503 reading double-devin-secret.json and double-devin-secret in work.",
        ),
        makeDiagAccount(
          "devin:desk:hub:env-prefixed-secret.json:work",
          "EnvPrefixed · Work",
          "503 reading env-prefixed-secret.json and env-prefixed-secret in work.",
        ),
        makeDiagAccount(
          "devin:hub:prefixed:raw.json:work",
          "PrefixedRaw · Work",
          "503 reading prefixed:raw.json and prefixed:raw in work.",
        ),
        makeDiagAccount(
          "devin:hub:prefixed-opaque:work",
          "PrefixedOpaque · Work",
          "503 reading prefixed-opaque in work.",
        ),
      ],
    };
    const diagBeforeSnapshot = diagnosticReport.accounts.map((account) => ({
      id: account.id,
      resetCreditInput: account.resetCreditInput,
    }));

    for (const sourcesArg of [undefined, workspaceSources] as const) {
      const collectedItem = usageLimitsBannerItem(
        sourcesArg ? "usage-limits:ws-collected-sources" : "usage-limits:ws-collected-report-only",
        collected!,
        envA,
        () => {},
        undefined,
        sourcesArg,
      );
      const diagItem = usageLimitsBannerItem(
        sourcesArg ? "usage-limits:ws-with-sources" : "usage-limits:ws-report-only",
        diagnosticReport,
        envA,
        () => {},
        undefined,
        sourcesArg,
      );
      await screen.rerender(
        <div>
          <div data-testid="ws-collected-composer">{collectedItem.children}</div>
          <div data-testid="ws-combined-composer">{diagItem.children}</div>
        </div>,
      );
      const collectedText = screen.getByTestId("ws-collected-composer").element().textContent ?? "";
      expect(collectedText).toContain("Devin · Office · Work (1)");
      expect(collectedText).toContain("Devin · East · Work");
      expect(collectedText).not.toContain("private-secret");
      expect(collectedText).not.toContain("private · mid");
      expect(collectedText).not.toContain("private · opaque:id");
      expect(collectedText).not.toContain("private · opaque%3Aid");
      expect(collectedText).not.toContain("colon-src-secret");
      expect(collectedText).not.toContain("alice@example.com");

      const text = screen.getByTestId("ws-combined-composer").element().textContent ?? "";
      expect(text).toContain("Devin · Office · Work (1)");
      expect(text).toContain("Devin · Hub · Work (1)");
      expect(text).toContain("Devin · Hub · Work (2)");
      expect(text).toContain("Devin · East · Work");
      expect(text).toContain("Devin · Office · Team Lead");
      expect(text).toContain("Devin · Prefixed · Work");
      expect(text).toContain("Devin · Double · Work");
      expect(text).toContain("Devin · EnvPrefixed · Work");
      expect(text).toContain("Devin · PrefixedRaw · Work");
      expect(text).toContain("Devin · PrefixedOpaque · Work");
      expect(text).toContain("503 for AE in work.");
      expect(text).not.toContain("private-secret");
      expect(text).not.toContain("private · mid");
      expect(text).not.toContain("private · opaque:id");
      expect(text).not.toContain("private · opaque%3Aid");
      expect(text).not.toContain("private:raw");
      expect(text).not.toContain("opaque-stem");
      expect(text).not.toContain("hub-secret");
      expect(text).not.toContain("colon-src-secret");
      expect(text).not.toContain("private · opaque:legacy");
      expect(text).not.toContain("safe-control");
      expect(text).not.toContain("prefixed-secret");
      expect(text).not.toContain("double-devin-secret");
      expect(text).not.toContain("env-prefixed-secret");
      expect(text).not.toContain("prefixed:raw");
      expect(text).not.toContain("prefixed-opaque");
      expect(text).not.toContain("alice@example.com");
      await expect
        .element(screen.getByRole("button", { name: "Toggle account label visibility" }).first())
        .toBeVisible();
    }
    expect(
      collected!.accounts.map((account) => ({
        id: account.id,
        resetCreditInput: account.resetCreditInput,
      })),
    ).toEqual(collectedBeforeSnapshot);
    expect(
      diagnosticReport.accounts.map((account) => ({
        id: account.id,
        resetCreditInput: account.resetCreditInput,
      })),
    ).toEqual(diagBeforeSnapshot);

    // Real collected rows with .json workspaces and source IDs such as devin, hub, crew.json, and org:west.
    const jsonWorkspaceSources: UsageLimitSourceSnapshots = [
      {
        id: UsageLimitSourceId.make("devin"),
        kind: "cliproxy",
        label: "Office · Work",
        checkedAt,
        accounts: [
          {
            id: "private-secret.json",
            workspaceId: "work.json",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            usageLimits: {
              checkedAt,
              windows: [devinDailyWindow(20)],
              resetCredits: { availableCount: 1, nextCreditId: "cred-ws-json-1" },
            },
          },
        ],
      },
      {
        id: UsageLimitSourceId.make("hub"),
        kind: "cliproxy",
        label: "Hub",
        checkedAt,
        accounts: [
          {
            id: "private-secret.json",
            workspaceId: "work.json",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            usageLimits: {
              checkedAt,
              windows: [],
              unavailable: {
                reason: "probeFailed",
                message: "503 reading private-secret.json (private-secret) in work.json.",
              },
            },
          },
        ],
      },
      {
        id: UsageLimitSourceId.make("crew.json"),
        kind: "cliproxy",
        label: "crew.json",
        checkedAt,
        accounts: [
          {
            id: "opaque-stem",
            workspaceId: "work.json",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            usageLimits: {
              checkedAt,
              windows: [],
              unavailable: {
                reason: "probeFailed",
                message: "503 reading opaque-stem in work.json.",
              },
            },
          },
        ],
      },
      {
        id: UsageLimitSourceId.make("org:west"),
        kind: "cliproxy",
        label: "Org West",
        checkedAt,
        accounts: [
          {
            id: "private-secret.json",
            workspaceId: "org:work.json",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            usageLimits: {
              checkedAt,
              windows: [],
              unavailable: {
                reason: "probeFailed",
                message: "503 reading private-secret.json in org:work.json.",
              },
            },
          },
        ],
      },
    ];
    const jsonCollected = collectProviderUsageLimits(
      devinProvider.instanceId,
      [devinProvider],
      jsonWorkspaceSources,
      Date.parse(checkedAt),
    );
    expect(jsonCollected).not.toBeNull();
    const jsonCollectedSnapshot = jsonCollected!.accounts.map((account) => ({
      id: account.id,
      resetCreditInput: account.resetCreditInput,
    }));
    const devinJsonRow = jsonCollected!.accounts.find(
      (account) => account.id === "devin:private-secret.json:work.json",
    );
    expect(devinJsonRow?.resetCreditInput).toEqual({
      sourceId: UsageLimitSourceId.make("devin"),
      accountId: "private-secret.json",
      creditId: "cred-ws-json-1",
    });

    const collectedIsolatedChecks: ReadonlyArray<{
      readonly id: string;
      readonly expectHeading: string;
      readonly expectKeep?: string;
      readonly expectHidden: readonly string[];
    }> = [
      {
        id: "devin:private-secret.json:work.json",
        expectHeading: "Devin · Office · Work",
        expectHidden: ["private-secret"],
      },
      {
        id: "hub:private-secret.json:work.json",
        expectHeading: "Devin · Hub",
        expectKeep: "in work.json.",
        expectHidden: ["private-secret"],
      },
      {
        id: "crew.json:opaque-stem:work.json",
        expectHeading: "Devin · crew.json",
        expectKeep: "in work.json.",
        expectHidden: ["opaque-stem"],
      },
      {
        id: "org%3Awest:private-secret.json:org%3Awork.json",
        expectHeading: "Devin · Org West",
        expectKeep: "in org:work.json.",
        expectHidden: ["private-secret"],
      },
    ];
    for (const check of collectedIsolatedChecks) {
      const account = jsonCollected!.accounts.find((entry) => entry.id === check.id);
      expect(account, `missing collected account ${check.id}`).toBeDefined();
      const singleCollectedReport: UsageLimitsReport = {
        createdAt: checkedAt,
        notices: [],
        accounts: [account!],
      };
      for (const sourcesArg of [undefined, jsonWorkspaceSources] as const) {
        const item = usageLimitsBannerItem(
          `usage-limits:json-collected:${check.id}:${sourcesArg ? "src" : "rep"}`,
          singleCollectedReport,
          envA,
          () => {},
          undefined,
          sourcesArg,
        );
        await screen.rerender(
          <div>
            <div data-testid="iso-desc">{item.description}</div>
            <div data-testid="iso-body">{item.children}</div>
          </div>,
        );
        const desc = screen.getByTestId("iso-desc").element().textContent ?? "";
        const body = screen.getByTestId("iso-body").element().textContent ?? "";
        expect(desc).toContain(check.expectHeading);
        if (check.expectKeep) expect(body).toContain(check.expectKeep);
        for (const hidden of check.expectHidden) {
          expect(desc).not.toContain(hidden);
          expect(body).not.toContain(hidden);
        }
      }
    }
    expect(
      jsonCollected!.accounts.map((account) => ({
        id: account.id,
        resetCreditInput: account.resetCreditInput,
      })),
    ).toEqual(jsonCollectedSnapshot);

    // Isolated single-account reports so sibling rows cannot mask diagnostics.
    const isolatedCases: ReadonlyArray<{
      readonly id: string;
      readonly label: string;
      readonly message: string;
      readonly expectHeading: string;
      readonly expectKeep: string;
      readonly expectHidden: readonly string[];
      readonly sources?: UsageLimitSourceSnapshots;
    }> = [
      {
        id: "devin:private-secret.json:work.json",
        label: "Office · Work",
        message: "503 reading private-secret.json (private-secret) in work.json.",
        expectHeading: "Devin · Office · Work",
        expectKeep: "in work.json.",
        expectHidden: ["private-secret"],
      },
      {
        id: "devin:private-secret.json:work.json",
        label: "Office · work.json",
        message: "503 reading private-secret.json (private-secret) in work.json.",
        expectHeading: "Devin · Office · work.json",
        expectKeep: "in work.json.",
        expectHidden: ["private-secret"],
      },
      {
        id: "hub:private-secret.json:work.json",
        label: "Office · work.json",
        message: "503 reading private-secret.json (private-secret) in work.json.",
        expectHeading: "Devin · Office · work.json",
        expectKeep: "in work.json.",
        expectHidden: ["private-secret"],
      },
      {
        id: "devin:opaque-stem:work",
        label: "Office · Work",
        message: "503 reading opaque-stem in work.",
        expectHeading: "Devin · Office · Work",
        expectKeep: "in work.",
        expectHidden: ["opaque-stem"],
      },
      {
        id: "devin:opaque-stem:work.json",
        label: "Office · work.json",
        message: "503 reading opaque-stem in work.json.",
        expectHeading: "Devin · Office · work.json",
        expectKeep: "in work.json.",
        expectHidden: ["opaque-stem"],
      },
      {
        id: "devin:hub:prefixed-opaque",
        label: "Hub · prefixed-opaque",
        message: "503 reading prefixed-opaque.",
        expectHeading: "Devin · Hub",
        expectKeep: "503 reading",
        expectHidden: ["prefixed-opaque"],
      },
      {
        id: "devin:hub:prefixed-opaque",
        label: "PrefixedOpaque · Work",
        message: "503 reading prefixed-opaque.",
        expectHeading: "Devin · PrefixedOpaque · Work",
        expectKeep: "503 reading",
        expectHidden: ["prefixed-opaque"],
      },
      {
        id: "devin:hub:prefixed-opaque:work.json",
        label: "Office · work.json",
        message: "503 reading prefixed-opaque in work.json.",
        expectHeading: "Devin · Office · work.json",
        expectKeep: "in work.json.",
        expectHidden: ["prefixed-opaque"],
      },
      {
        id: "devin:main:hub:prefixed-opaque",
        label: "Hub · prefixed-opaque",
        message: "503 reading prefixed-opaque.",
        expectHeading: "Devin · Hub",
        expectKeep: "503 reading",
        expectHidden: ["prefixed-opaque"],
      },
      {
        id: "devin:main:hub:prefixed-opaque",
        label: "Office · Work",
        message: "503 reading prefixed-opaque.",
        expectHeading: "Devin · Office · Work",
        expectKeep: "503 reading",
        expectHidden: ["prefixed-opaque"],
      },
      {
        id: "devin:main:hub:prefixed-opaque:work.json",
        label: "Office · work.json",
        message: "503 reading prefixed-opaque in work.json.",
        expectHeading: "Devin · Office · work.json",
        expectKeep: "in work.json.",
        expectHidden: ["prefixed-opaque"],
      },
      {
        id: "devin:https://hub.example:2026-private.json:work",
        label: "Office · Work",
        message: "503 reading 2026-private.json (2026-private) in work.",
        expectHeading: "Devin · Office · Work",
        expectKeep: "in work.",
        expectHidden: ["2026-private", "2026"],
      },
      {
        id: "devin:https://hub.example:8443/api:2026-private.json:work.json",
        label: "Office · work.json",
        message: "503 reading 2026-private.json (2026-private) in work.json.",
        expectHeading: "Devin · Office · work.json",
        expectKeep: "in work.json.",
        expectHidden: ["2026-private", "2026"],
      },
      {
        id: "devin:https://[2001:db8::1]:8443/hub:2026-private.json:work.json",
        label: "Office · Work",
        message: "503 reading 2026-private.json (2026-private) in work.json.",
        expectHeading: "Devin · Office · Work",
        expectKeep: "in work.json.",
        expectHidden: ["2026-private", "2026"],
      },
      {
        id: "devin:https://hub.example::8080:work",
        label: "Office · 8080",
        message: "503 reading /creds/8080 in work.",
        expectHeading: "Devin · Office",
        expectKeep: "in work.",
        expectHidden: ["8080"],
      },
      {
        id: "devin:private · opaque%253Aid.json:work.json",
        label: "Office · Work",
        message:
          "503 reading private · opaque%3Aid.json beside private · opaque:id.json in work.json.",
        expectHeading: "Devin · Office · Work",
        expectKeep: "beside private · opaque:id.json in work.json.",
        expectHidden: ["opaque%3Aid"],
      },
      {
        id: "devin:alice.json:zone-1",
        label: "Office · Zone-1",
        message:
          "503 reading alice.json. Try again in zone-1. Error reading a response. Check the account rate.",
        expectHeading: "Devin · Office · Zone-1",
        expectKeep:
          "503 reading ••••••. Try again in zone-1. Error reading a response. Check the account rate.",
        expectHidden: ["alice"],
      },
      {
        id: "devin:devin:alice.json:zone-1",
        label: "Office · Zone-1",
        message:
          "503 while reading alice.json (permission denied). Try again in zone-1. Check the account rate.",
        expectHeading: "Devin · Office · Zone-1",
        expectKeep:
          "503 while reading •••••• (permission denied). Try again in zone-1. Check the account rate.",
        expectHidden: ["alice"],
      },
      {
        id: "devin:alice.json:zone-1",
        label: "Office · Unrelated Alias",
        message: '503 reading "alice.json" and ./alice.json in zone-1.',
        expectHeading: "Devin · Office · Unrelated Alias",
        expectKeep: '503 reading "••••••" and ./•••••• in zone-1.',
        expectHidden: ["alice"],
      },
      {
        id: "devin:org%3Awest:alice.json",
        label: "Office · alice",
        message: "503 reading alice.json. Try again in work.json. Error reading a response.",
        expectHeading: "Devin · Office",
        expectKeep: "503 reading ••••••. Try again in work.json. Error reading a response.",
        expectHidden: ["alice"],
      },
      {
        id: "devin:main:org%3Awest:alice.json",
        label: "Office · alice",
        message: "503 while reading alice.json (permission denied). Check the account rate.",
        expectHeading: "Devin · Office",
        expectKeep: "503 while reading •••••• (permission denied). Check the account rate.",
        expectHidden: ["alice"],
      },
      {
        id: "devin:devin%3Aroot:alice.json",
        label: "Office · alice",
        message: "503 reading ./alice.json. Retry a moment later.",
        expectHeading: "Devin · Office",
        expectKeep: "503 reading ./••••••. Retry a moment later.",
        expectHidden: ["alice"],
      },
      {
        id: "devin:hub.1:x.json",
        label: "Office · x",
        message: "503 reading x.json. 503 reading x. Try again in work.json.",
        expectHeading: "Devin · Office",
        expectKeep: "503 reading ••••••. 503 reading ••••••. Try again in work.json.",
        expectHidden: ["x.json"],
      },
      {
        id: "devin:hub.1:a.json",
        label: "Office · a",
        message:
          "503 reading a.json. 503 reading a. Error reading a response. Check the account rate.",
        expectHeading: "Devin · Office",
        expectKeep:
          "503 reading ••••••. 503 reading ••••••. Error reading a response. Check the account rate.",
        expectHidden: ["a.json"],
      },
      {
        id: "devin:crew.json:prefixed-opaque",
        label: "Office · prefixed-opaque",
        message: "503 reading prefixed-opaque. Try again in work.json.",
        expectHeading: "Devin · Office",
        expectKeep: "503 reading ••••••. Try again in work.json.",
        expectHidden: ["prefixed-opaque"],
      },
      {
        id: "devin:org%3Awest:alice.json",
        label: "Office · Unrelated Alias",
        message:
          '503 reading alice.json. 503 while reading alice.json (permission denied). 503 reading "alice.json". 503 reading ./alice.json. Try again in work.json. Error reading a response. Check the account rate.',
        expectHeading: "Devin · Office · Unrelated Alias",
        expectKeep:
          '503 reading ••••••. 503 while reading •••••• (permission denied). 503 reading "••••••". 503 reading ./••••••. Try again in work.json. Error reading a response. Check the account rate.',
        expectHidden: ["alice"],
      },
      {
        id: "devin:crew.json:prefixed-opaque",
        label: "Office · Unrelated Alias",
        message:
          '503 reading prefixed-opaque. 503 while reading prefixed-opaque (permission denied). 503 reading "prefixed-opaque". 503 reading ./prefixed-opaque. Try again in zone-1. Error reading a response. Check the account rate.',
        expectHeading: "Devin · Office · Unrelated Alias",
        expectKeep:
          '503 reading ••••••. 503 while reading •••••• (permission denied). 503 reading "••••••". 503 reading ./••••••. Try again in zone-1. Error reading a response. Check the account rate.',
        expectHidden: ["prefixed-opaque"],
      },
      {
        id: "devin:main:hub.1:a.json",
        label: "Office · Unrelated Alias",
        message:
          '503 reading a.json. 503 while reading a.json (permission denied). 503 reading "a.json". 503 reading ./a.json. Try again in work.json. Error reading a response. Check the account rate.',
        expectHeading: "Devin · Office · Unrelated Alias",
        expectKeep:
          '503 reading ••••••. 503 while reading •••••• (permission denied). 503 reading "••••••". 503 reading ./••••••. Try again in work.json. Error reading a response. Check the account rate.',
        expectHidden: ["a.json"],
      },
      {
        id: "devin:a.json:work.json",
        label: "Office · Work.json",
        message:
          '503 reading a.json. 503 reading "a". Try again in work.json. Error reading a response. Check the account rate.',
        expectHeading: "Devin · Office · Work.json",
        expectKeep:
          '503 reading ••••••. 503 reading "••••••". Try again in work.json. Error reading a response. Check the account rate.',
        expectHidden: ["a.json"],
      },
      {
        id: "devin:hub:alpha.json",
        label: "Office · alpha.json",
        message: "503 reading alpha.json. Try again in work.json.",
        expectHeading: "Devin · Office",
        expectKeep: "503 reading ••••••. Try again in work.json.",
        expectHidden: ["alpha.json"],
      },
      {
        id: "devin:org%3Awest:alice.json",
        label: "Office · Unrelated Alias",
        message: "503 for alice.json in work.json. Error reading a response.",
        expectHeading: "Devin · Office · Unrelated Alias",
        expectKeep: "503 for •••••• in work.json. Error reading a response.",
        expectHidden: ["alice"],
        sources: [
          {
            id: UsageLimitSourceId.make("org:west"),
            kind: "cliproxy",
            label: "Office",
            checkedAt,
            accounts: [
              {
                id: "alice.json",
                driver: ProviderDriverKind.make("acpRegistry"),
                usageProviderKind: "devin",
                usageLimits: { checkedAt, windows: [] },
              },
            ],
          },
        ],
      },
    ];
    for (const [index, entry] of isolatedCases.entries()) {
      const singleCaseReport: UsageLimitsReport = {
        createdAt: checkedAt,
        notices: [],
        accounts: [makeDiagAccount(entry.id, entry.label, entry.message)],
      };
      const item = usageLimitsBannerItem(
        `usage-limits:isolated:${index}`,
        singleCaseReport,
        envA,
        () => {},
        undefined,
        entry.sources,
      );
      await screen.rerender(
        <div>
          <div data-testid="iso-desc">{item.description}</div>
          <div data-testid="iso-body">{item.children}</div>
        </div>,
      );
      const desc = screen.getByTestId("iso-desc").element().textContent ?? "";
      const body = screen.getByTestId("iso-body").element().textContent ?? "";
      expect(desc, `case ${index} (${entry.id}) heading`).toBe(entry.expectHeading);
      expect(body, `case ${index} (${entry.id}) keep`).toContain(entry.expectKeep);
      for (const hidden of entry.expectHidden) {
        expect(desc, `case ${index} (${entry.id}) desc hide ${hidden}`).not.toContain(hidden);
        expect(body, `case ${index} (${entry.id}) body hide ${hidden}`).not.toContain(hidden);
      }
    }
  });

  it("sanitizes external provider dashboard card messages from selected environments with Devin visible and hidden while preserving grouping, eligibility, ChatGPT copy, and URLs", async () => {
    using _timers = fakeTimers({ now: Date.parse(checkedAt) });
    const envA = EnvironmentId.make("env-a");
    const envB = EnvironmentId.make("env-b");
    const externalUrl = "https://dashboard.example.com/usage";

    const externalA: ServerProvider = {
      instanceId: ProviderInstanceId.make("acpRegistry_ext_a"),
      driver: ProviderDriverKind.make("acpRegistry"),
      usageProviderKind: "acpRegistry",
      displayName: "Generic Ext A",
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt,
      models: [],
      slashCommands: [],
      skills: [],
      usageLimits: {
        checkedAt,
        windows: [],
        externalUsage: { label: "External Dashboard", url: externalUrl },
      },
    };
    const externalB: ServerProvider = {
      ...externalA,
      instanceId: ProviderInstanceId.make("acpRegistry_ext_b"),
      displayName: "Generic Ext B",
      usageLimits: {
        checkedAt,
        windows: [],
        unavailable: {
          reason: "probeFailed",
          message:
            "External 503 reading private-secret.json (private-secret) for alice@example.com near env-b-secret.json.",
        },
        externalUsage: { label: "External Dashboard", url: externalUrl },
      },
    };
    const signedOutExternal: ServerProvider = {
      ...externalA,
      instanceId: ProviderInstanceId.make("acpRegistry_ext_signed_out"),
      displayName: "Signed Out Ext",
      auth: { status: "unauthenticated" },
      usageLimits: {
        checkedAt,
        windows: [],
        unavailable: { reason: "probeFailed", message: "Should not render." },
        externalUsage: {
          label: "Signed Out Dashboard",
          url: "https://signedout.example.com/usage",
        },
      },
    };
    const chatGpt = managedChatGpt("chatgpt_ext_card", "ChatGPT Work");

    const registry = AtomRegistry.make();
    registry.set(
      presentationsAtom.current!,
      new Map([
        [
          envA,
          {
            entry: { target: { label: "Env A" } },
            serverConfig: {
              providers: [externalA, externalB, signedOutExternal, chatGpt],
              usageLimitSources: [
                {
                  id: UsageLimitSourceId.make("devin"),
                  kind: "cliproxy",
                  label: "Office · Work",
                  checkedAt,
                  accounts: [
                    {
                      id: "private-secret.json",
                      workspaceId: "work",
                      driver: ProviderDriverKind.make("acpRegistry"),
                      usageProviderKind: "devin",
                      usageLimits: { checkedAt, windows: [devinDailyWindow(20)] },
                    },
                  ],
                },
              ],
            },
          },
        ],
        [
          envB,
          {
            entry: { target: { label: "Env B" } },
            serverConfig: {
              providers: [],
              usageLimitSources: [
                {
                  id: UsageLimitSourceId.make("hub-b"),
                  kind: "cliproxy",
                  label: "Hub B",
                  checkedAt,
                  accounts: [
                    {
                      id: "env-b-secret.json",
                      driver: ProviderDriverKind.make("acpRegistry"),
                      usageProviderKind: "devin",
                      usageLimits: { checkedAt, windows: [devinDailyWindow(10)] },
                    },
                  ],
                },
              ],
            },
          },
        ],
      ]),
    );

    const findCard = (container: Element, heading: string) =>
      Array.from(container.querySelectorAll("section")).find((section) =>
        section.querySelector("h2")?.textContent?.includes(heading),
      );

    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <UsageLimitsSection
          selectedEnvironmentIds={new Set([envA])}
          hiddenProviders={new Set()}
          now={Date.parse(checkedAt)}
        />
      </RegistryContext.Provider>,
    );

    for (const hiddenProviders of [
      new Set<UsageProviderKind>(),
      new Set<UsageProviderKind>(["devin"]),
    ]) {
      await screen.rerender(
        <RegistryContext.Provider value={registry}>
          <UsageLimitsSection
            selectedEnvironmentIds={new Set([envA])}
            hiddenProviders={hiddenProviders}
            now={Date.parse(checkedAt)}
          />
        </RegistryContext.Provider>,
      );
      const extCard = findCard(screen.container, "External Dashboard");
      expect(extCard).toBeDefined();
      const extText = extCard?.textContent ?? "";
      expect(extText).toContain("Generic Ext A on Env A, Generic Ext B on Env A");
      expect(extText).toContain("External 503 reading");
      expect(extText).toContain("for AE near env-b-secret.json.");
      expect(extText).toContain("Manage usage");
      expect(extText).not.toContain("private-secret");
      expect(extText).not.toContain("alice@example.com");

      const chatGptCard = findCard(screen.container, "ChatGPT usage");
      expect(chatGptCard).toBeDefined();
      expect(chatGptCard?.textContent).toContain("ChatGPT Work on Env A");
      expect(chatGptCard?.textContent).toContain(
        "View usage in ChatGPT with your connected account.",
      );
      expect(findCard(screen.container, "Signed Out Dashboard")).toBeUndefined();
    }

    // Selecting both envA and envB masks both selected environments' filenames inside the card.
    await screen.rerender(
      <RegistryContext.Provider value={registry}>
        <UsageLimitsSection
          selectedEnvironmentIds={new Set([envA, envB])}
          hiddenProviders={new Set(["devin"])}
          now={Date.parse(checkedAt)}
        />
      </RegistryContext.Provider>,
    );
    const bothEnvCard = findCard(screen.container, "External Dashboard");
    expect(bothEnvCard).toBeDefined();
    const bothEnvText = bothEnvCard?.textContent ?? "";
    expect(bothEnvText).toContain("External 503 reading");
    expect(bothEnvText).toContain("for AE near");
    expect(bothEnvText).not.toContain("private-secret");
    expect(bothEnvText).not.toContain("env-b-secret");
  });

  it("rebuilds open useUsageLimitsPanel Devin reports at exact raw deadlines across stale refreshes, earlier replacements, dismissal timer cleanup, reopening and provider isolation", async () => {
    const startMs = Date.parse("2026-10-25T16:00:00.000Z");
    const wholeResetAt = "2026-10-25T16:00:30.000Z";
    const modelResetAt = "2026-10-25T16:00:45.000Z";
    const dailyResetsAt = "2026-10-26T00:00:00.000Z";
    const weeklyResetsAt = "2026-11-01T00:00:00.000Z";
    using _timers = fakeTimers({ now: startMs });

    const deskId = EnvironmentId.make("desk");
    const devinWholeId = ProviderInstanceId.make("acpRegistry_devin_whole");
    const devinModelId = ProviderInstanceId.make("acpRegistry_devin_model");
    const codexId = ProviderInstanceId.make("codex_isolated");

    const buildProviders = (
      wholeDeadline = wholeResetAt,
      modelDeadline = modelResetAt,
      includeCredits = true,
    ): readonly ServerProvider[] => [
      {
        instanceId: devinWholeId,
        driver: ProviderDriverKind.make("acpRegistry"),
        usageProviderKind: "devin",
        displayName: "Devin Whole",
        enabled: true,
        installed: true,
        version: "1.0.0",
        status: "ready",
        auth: { status: "authenticated", email: "devin-live@example.com" },
        checkedAt,
        models: [],
        slashCommands: [],
        skills: [],
        usageLimits: {
          checkedAt: "2026-10-25T15:55:00.000Z",
          credentialFingerprint: "fp-devin-live",
          windows: [
            devinDailyWindow(20, dailyResetsAt),
            devinRateLimitWindow({ resetsAt: wholeDeadline }),
          ],
          ...(includeCredits ? { resetCredits: { availableCount: 2 } } : {}),
        },
      },
      {
        instanceId: devinModelId,
        driver: ProviderDriverKind.make("acpRegistry"),
        usageProviderKind: "devin",
        displayName: "Devin Model",
        enabled: true,
        installed: true,
        version: "1.0.0",
        status: "ready",
        auth: { status: "unknown" },
        checkedAt,
        models: [],
        slashCommands: [],
        skills: [],
        usageLimits: {
          checkedAt: "2026-10-25T15:58:00.000Z",
          credentialFingerprint: "fp-devin-live",
          windows: [
            devinDailyWindow(35, dailyResetsAt),
            devinWeeklyWindow(45, weeklyResetsAt),
            devinRateLimitWindow({ resetsAt: modelDeadline, modelIds: ["swe-2"] }),
          ],
        },
      },
      {
        instanceId: codexId,
        driver: ProviderDriverKind.make("codex"),
        displayName: "Codex",
        enabled: true,
        installed: true,
        version: "1.0.0",
        status: "ready",
        auth: { status: "authenticated", email: "codex@example.com" },
        checkedAt,
        models: [],
        slashCommands: [],
        skills: [],
        usageLimits: {
          checkedAt,
          windows: [
            {
              id: "five_hour",
              kind: "session",
              label: "5h",
              usedPercent: 15,
              resetsAt: dailyResetsAt,
            },
          ],
        },
      },
    ];

    const buildSources = (includeCredits = true): UsageLimitSourceSnapshots => [
      {
        id: UsageLimitSourceId.make("devin-live-hub"),
        kind: "cliproxy",
        label: "CLI Proxy",
        checkedAt,
        error: "Notice mentioning secret-devin-live.json in hub sync.",
        accounts: [
          {
            id: "secret-devin-live.json",
            driver: ProviderDriverKind.make("acpRegistry"),
            usageProviderKind: "devin",
            email: "devin-live@example.com",
            usageLimits: {
              checkedAt: "2026-10-25T15:57:00.000Z",
              credentialFingerprint: "fp-devin-live",
              windows: [],
              ...(includeCredits
                ? { resetCredits: { availableCount: 2, nextCreditId: "hub-live-credit" } }
                : {}),
            },
          },
        ],
      },
    ];

    // 1) Timer cleanup & Enter dismissal before expiry: verifies exact deadline timer and minuteTick cleanup.
    let activeMinuteSubscribers = 0;
    const realMinuteSubscribe = minuteTick.subscribe;
    const minuteSpy = vi.spyOn(minuteTick, "subscribe").mockImplementation((listener) => {
      activeMinuteSubscribers += 1;
      const unsubscribe = realMinuteSubscribe(listener);
      return () => {
        activeMinuteSubscribers -= 1;
        unsubscribe();
      };
    });
    const activeDeadlineTimers = new Set<unknown>();
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
      fn: TimerHandler,
      delay?: number,
      ...args: unknown[]
    ) => {
      const id = realSetTimeout(fn, delay, ...args);
      if (typeof delay === "number" && delay >= 20_000 && delay <= 35_000) {
        activeDeadlineTimers.add(id);
      }
      return id;
    }) as typeof globalThis.setTimeout);
    const clearTimeoutSpy = vi.spyOn(globalThis, "clearTimeout").mockImplementation(((
      id?: Parameters<typeof globalThis.clearTimeout>[0],
    ) => {
      if (id !== undefined) activeDeadlineTimers.delete(id);
      return realClearTimeout(id);
    }) as typeof globalThis.clearTimeout);

    try {
      await using timerScreen = await render(
        <PanelHarness
          environmentId={deskId}
          providerInstanceId={devinWholeId}
          providers={buildProviders(wholeResetAt, modelResetAt, false)}
          sources={buildSources(false)}
        />,
      );
      expect(activeMinuteSubscribers).toBe(0);
      expect(activeDeadlineTimers.size).toBe(0);

      await userEvent.click(timerScreen.getByRole("button", { name: "Open limits" }));
      expect(timerScreen.getByTestId("panel-body").element().textContent).toContain(
        "Requests are blocked until the limit resets.",
      );
      expect(activeDeadlineTimers.size).toBeGreaterThan(0);

      const dismissBeforeExpiry = timerScreen.getByRole("button", {
        name: "Dismiss usage limits",
      });
      (dismissBeforeExpiry.element() as HTMLElement).focus();
      await userEvent.keyboard("{Enter}");
      expect(timerScreen.container.querySelector('[data-testid="panel-banner"]')).toBeNull();
      await vi.waitFor(() => {
        expect(activeMinuteSubscribers).toBe(0);
        expect(activeDeadlineTimers.size).toBe(0);
      });

      // Advance past both expiries while closed: panel stays closed and no timer fires it open.
      await act(() => vi.advanceTimersByTime(50_000));
      expect(timerScreen.container.querySelector('[data-testid="panel-banner"]')).toBeNull();
      expect(activeMinuteSubscribers).toBe(0);
      expect(activeDeadlineTimers.size).toBe(0);

      // Reopen with fresh timestamp reflects expired scope.
      await userEvent.click(timerScreen.getByRole("button", { name: "Open limits" }));
      expect(timerScreen.getByTestId("panel-body").element().textContent).not.toContain(
        "blocked until",
      );
    } finally {
      minuteSpy.mockRestore();
      setTimeoutSpy.mockRestore();
      clearTimeoutSpy.mockRestore();
    }

    // Reset clock to :00 for the full live expiry sequence with credits and source context.
    vi.setSystemTime(startMs);
    await using screen = await render(
      <PanelHarness
        environmentId={deskId}
        providerInstanceId={devinWholeId}
        providers={buildProviders()}
        sources={buildSources()}
      />,
    );

    // Open at :00 -> whole-instance restriction covers swe-2; source context sanitizes filename.
    await userEvent.click(screen.getByRole("button", { name: "Open limits" }));
    const initialBanner = screen.getByTestId("panel-banner").element();
    const openedBannerId = initialBanner.getAttribute("data-banner-id");
    expect(openedBannerId).toMatch(new RegExp(`^usage-limits:panel:${devinWholeId}:\\d+$`));
    const initialBody = screen.getByTestId("panel-body").element().textContent ?? "";
    expect(initialBody).toContain("Requests are blocked until the limit resets.");
    expect(initialBody).not.toContain("Requests for swe-2 are blocked until the limit resets.");
    expect(initialBody).toContain("65% left");
    expect(initialBody).toContain("55% left");
    expect(initialBody).toContain("2");
    expect(initialBody).not.toContain("secret-devin-live.json");

    // Replace snapshots at +15s: still whole-instance, same opening banner identity.
    await act(() => vi.advanceTimersByTime(15_000));
    await screen.rerender(
      <PanelHarness
        environmentId={deskId}
        providerInstanceId={devinWholeId}
        providers={buildProviders()}
        sources={buildSources()}
      />,
    );
    expect(screen.getByTestId("panel-banner").element().getAttribute("data-banner-id")).toBe(
      openedBannerId,
    );
    expect(screen.getByTestId("panel-body").element().textContent).toContain(
      "Requests are blocked until the limit resets.",
    );

    // At +30s: whole-instance expires, revealing swe-2 only; opening identity, meters and credits remain.
    await act(() => vi.advanceTimersByTime(15_000));
    expect(screen.getByTestId("panel-banner").element().getAttribute("data-banner-id")).toBe(
      openedBannerId,
    );
    const midBody = screen.getByTestId("panel-body").element().textContent ?? "";
    expect(midBody).not.toContain("Requests are blocked until the limit resets.");
    expect(midBody).toContain("Requests for swe-2 are blocked until the limit resets.");
    expect(midBody).toContain("65% left");
    expect(midBody).toContain("55% left");
    expect(midBody).not.toContain("secret-devin-live.json");

    // Replace with newly allocated stale readings at +35s (still carrying raw +30s and +45s stops):
    // whole-instance must stay expired and only swe-2 remains.
    await act(() => vi.advanceTimersByTime(5_000));
    await screen.rerender(
      <PanelHarness
        environmentId={deskId}
        providerInstanceId={devinWholeId}
        providers={buildProviders()}
        sources={buildSources()}
      />,
    );
    expect(screen.getByTestId("panel-banner").element().getAttribute("data-banner-id")).toBe(
      openedBannerId,
    );
    const staleMidBody = screen.getByTestId("panel-body").element().textContent ?? "";
    expect(staleMidBody).not.toContain("Requests are blocked until the limit resets.");
    expect(staleMidBody).toContain("Requests for swe-2 are blocked until the limit resets.");

    // At +45s: model restriction clears completely while plan windows and credits remain.
    await act(() => vi.advanceTimersByTime(10_000));
    expect(screen.getByTestId("panel-banner").element().getAttribute("data-banner-id")).toBe(
      openedBannerId,
    );
    const clearBody = screen.getByTestId("panel-body").element().textContent ?? "";
    expect(clearBody).not.toContain("Requests are blocked until the limit resets.");
    expect(clearBody).not.toContain("Requests for swe-2 are blocked until the limit resets.");
    expect(clearBody).toContain("65% left");
    expect(clearBody).toContain("55% left");

    // Replacing with an earlier deadline reschedules accurately (+60s -> replaced at +5s by +10s).
    const laterStartMs = startMs + 45_000;
    const farDeadline = new Date(laterStartMs + 60_000).toISOString();
    const earlierDeadline = new Date(laterStartMs + 10_000).toISOString();
    await screen.rerender(
      <PanelHarness
        environmentId={deskId}
        providerInstanceId={devinWholeId}
        providers={buildProviders(farDeadline, farDeadline)}
        sources={buildSources()}
      />,
    );
    expect(screen.getByTestId("panel-body").element().textContent).toContain(
      "Requests are blocked until the limit resets.",
    );
    await act(() => vi.advanceTimersByTime(5_000));
    await screen.rerender(
      <PanelHarness
        environmentId={deskId}
        providerInstanceId={devinWholeId}
        providers={buildProviders(earlierDeadline, farDeadline)}
        sources={buildSources()}
      />,
    );
    await act(() => vi.advanceTimersByTime(5_000));
    const rescheduledBody = screen.getByTestId("panel-body").element().textContent ?? "";
    expect(rescheduledBody).not.toContain("Requests are blocked until the limit resets.");
    expect(rescheduledBody).toContain("Requests for swe-2 are blocked until the limit resets.");

    // Dismissing via Enter keeps panel closed across expiry; reopening gets a fresh banner id and expired scope.
    const dismissButton = screen.getByRole("button", { name: "Dismiss usage limits" });
    (dismissButton.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    expect(screen.container.querySelector('[data-testid="panel-banner"]')).toBeNull();

    await act(() => vi.advanceTimersByTime(60_000));
    expect(screen.container.querySelector('[data-testid="panel-banner"]')).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Open limits" }));
    const reopenedBanner = screen.getByTestId("panel-banner").element();
    const reopenedBannerId = reopenedBanner.getAttribute("data-banner-id");
    expect(reopenedBannerId).toMatch(new RegExp(`^usage-limits:panel:${devinWholeId}:\\d+$`));
    expect(reopenedBannerId).not.toBe(openedBannerId);
    expect(screen.getByTestId("panel-body").element().textContent).not.toContain("blocked until");

    // Provider isolation: switching to non-Devin Codex closes Devin panel and arms no Devin deadline timer.
    const futureStop = new Date(laterStartMs + 100_000).toISOString();
    await screen.rerender(
      <PanelHarness
        environmentId={deskId}
        providerInstanceId={codexId}
        providers={buildProviders(futureStop, futureStop)}
        sources={buildSources()}
      />,
    );
    expect(screen.container.querySelector('[data-testid="panel-banner"]')).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Open limits" }));
    expect(screen.getByTestId("panel-body").element().textContent).toContain("85% left");
    expect(screen.getByTestId("panel-body").element().textContent).not.toContain("blocked until");
  });

  it("resolves authoritative Devin source identities once for headings and notices while preserving report-only fallbacks and single-pass escaping", async () => {
    using _timers = fakeTimers({ now: Date.parse(checkedAt) });
    const envA = EnvironmentId.make("env-a");
    const decodeReport = Schema.decodeUnknownSync(UsageLimitsReport);
    const decodeSources = Schema.decodeUnknownSync(UsageLimitSourceSnapshots);
    const devinProvider = managedDevin({ instanceId: "acpRegistry_devin_auth_id", windows: [] });

    const makeSource = (
      sourceId: string,
      label: string,
      accountId: string,
      workspaceId?: string,
      message?: string,
    ) => ({
      id: sourceId,
      kind: "cliproxy" as const,
      label,
      checkedAt,
      accounts: [
        {
          id: accountId,
          ...(workspaceId !== undefined ? { workspaceId } : {}),
          driver: "acpRegistry",
          usageProviderKind: "devin" as const,
          usageLimits: {
            checkedAt,
            windows: [],
            ...(message !== undefined
              ? { unavailable: { reason: "probeFailed" as const, message } }
              : {}),
          },
        },
      ],
    });

    const makeDecodedReport = (
      accounts: ReadonlyArray<{
        readonly id: string;
        readonly label: string;
        readonly message: string;
        readonly resetCreditInput?: UsageLimitsReport["accounts"][number]["resetCreditInput"];
      }>,
      notices: readonly string[] = [],
    ): UsageLimitsReport =>
      decodeReport({
        createdAt: checkedAt,
        notices: [...notices],
        accounts: accounts.map((account) => ({
          id: account.id,
          driver: "acpRegistry",
          usageProviderKind: "devin",
          label: account.label,
          ...(account.resetCreditInput !== undefined
            ? { resetCreditInput: account.resetCreditInput }
            : {}),
          limits: {
            checkedAt,
            windows: [],
            unavailable: { reason: "probeFailed", message: account.message },
          },
        })),
      });

    await using screen = await render(<div />);

    // 1) Real collected report for email-shaped workspace (`devin:private-secret.json:team@example.com`).
    const emailWsSources = decodeSources([
      makeSource(
        "devin",
        "Office",
        "private-secret.json",
        "team@example.com",
        "503 reading private-secret.json (private-secret) in team@example.com.",
      ),
    ]);
    const emailWsCollected = collectProviderUsageLimits(
      devinProvider.instanceId,
      [devinProvider],
      emailWsSources,
      Date.parse(checkedAt),
    );
    expect(emailWsCollected).not.toBeNull();
    const emailWsRow = emailWsCollected!.accounts.find((account) => !account.instanceId);
    expect(emailWsRow).toBeDefined();
    expect(emailWsRow!.id).toBe("devin:private-secret.json:team@example.com");
    expect(emailWsRow!.label).toBe("Office · private-secret");

    // 2) Five isolated single-account scenarios (plus controls), each verified without and with sources.
    const scenarios: ReadonlyArray<{
      readonly name: string;
      readonly id: string;
      readonly label: string;
      readonly message: string;
      readonly notice: string;
      readonly sources: UsageLimitSourceSnapshots;
      readonly modes: ReadonlyArray<"reportOnly" | "withSources">;
      readonly expectHeading: string;
      readonly expectBodyKeep: readonly string[];
      readonly expectHidden: readonly string[];
    }> = [
      {
        name: "email workspace collected stem",
        id: emailWsRow!.id,
        label: emailWsRow!.label,
        message: "503 reading private-secret.json (private-secret) in team@example.com.",
        notice: "Notice reading private-secret.json in team@example.com.",
        sources: emailWsSources,
        modes: ["reportOnly", "withSources"],
        expectHeading: "Devin · Office",
        expectBodyKeep: ["503 reading •••••• (••••••) in TE.", "Notice reading •••••• in TE."],
        expectHidden: ["private-secret", "team@example.com"],
      },
      {
        name: "extensionless alice with Zone-1 alias",
        id: "devin:alice:zone-1",
        label: "Office · Zone-1",
        message:
          "503 reading /creds/alice. 503 reading alice in zone-1. Try again in zone-1. Error reading a response. Check the account rate.",
        notice: "Notice opening /creds/alice in zone-1.",
        sources: decodeSources([makeSource("devin", "Office", "alice", "zone-1")]),
        modes: ["reportOnly", "withSources"],
        expectHeading: "Devin · Office · Zone-1",
        expectBodyKeep: [
          "503 reading /creds/••••••. 503 reading •••••• in zone-1. Try again in zone-1. Error reading a response. Check the account rate.",
          "Notice opening /creds/•••••• in zone-1.",
        ],
        expectHidden: ["alice"],
      },
      {
        name: "extensionless alice with unrelated alias",
        id: "devin:alice:zone-1",
        label: "Office · Unrelated Alias",
        message: "503 reading /creds/alice. Try again in zone-1.",
        notice: "Notice reading alice in zone-1.",
        sources: decodeSources([makeSource("devin", "Office", "alice", "zone-1")]),
        modes: ["reportOnly", "withSources"],
        expectHeading: "Devin · Office · Unrelated Alias",
        expectBodyKeep: [
          "503 reading /creds/••••••. Try again in zone-1.",
          "Notice reading •••••• in zone-1.",
        ],
        expectHidden: ["alice"],
      },
      {
        name: "source-backed lowercase workspace alias zone-1",
        id: "devin:alice:zone-1",
        label: "Office · zone-1",
        message: "503 reading /creds/alice. 503 reading alice in zone-1. Try again in zone-1.",
        notice: "Notice opening /creds/alice in zone-1.",
        sources: decodeSources([makeSource("devin", "Office", "alice", "zone-1")]),
        modes: ["withSources"],
        expectHeading: "Devin · Office · zone-1",
        expectBodyKeep: [
          "503 reading /creds/••••••. 503 reading •••••• in zone-1. Try again in zone-1.",
          "Notice opening /creds/•••••• in zone-1.",
        ],
        expectHidden: ["alice"],
      },
      {
        name: "competing historical before canonical source prefers exact canonical (preserves workspace alias)",
        id: "devin:alice:zone-1",
        label: "Office · zone-1",
        message: "503 reading /creds/alice. Try again later.",
        notice: "Notice reading alice in other-ws.",
        sources: decodeSources([
          makeSource("alice", "Historical", "zone-1"),
          makeSource("devin", "Office", "alice", "zone-1"),
        ]),
        modes: ["withSources"],
        expectHeading: "Devin · Office · zone-1",
        expectBodyKeep: [
          "503 reading /creds/••••••. Try again later.",
          "Notice reading •••••• in other-ws.",
        ],
        expectHidden: ["alice"],
      },
      {
        name: "competing historical before canonical source strips canonical account stem",
        id: "devin:alice:zone-1",
        label: "Office · alice",
        message: "503 reading /creds/alice. Try again later.",
        notice: "Notice reading alice in other-ws.",
        sources: decodeSources([
          makeSource("alice", "Historical", "zone-1"),
          makeSource("devin", "Office", "alice", "zone-1"),
        ]),
        modes: ["withSources"],
        expectHeading: "Devin · Office",
        expectBodyKeep: [
          "503 reading /creds/••••••. Try again later.",
          "Notice reading •••••• in other-ws.",
        ],
        expectHidden: ["alice"],
      },
      {
        name: "source-backed exact filename workspace with reading alice in work.json",
        id: "devin:alice:work.json",
        label: "Office · work.json",
        message: "503 reading alice in work.json. Try again in work.json.",
        notice: "Notice reading alice in work.json.",
        sources: decodeSources([makeSource("devin", "Office", "alice", "work.json")]),
        modes: ["withSources"],
        expectHeading: "Devin · Office · work.json",
        expectBodyKeep: [
          "503 reading •••••• in work.json. Try again in work.json.",
          "Notice reading •••••• in work.json.",
        ],
        expectHidden: ["alice"],
      },
      {
        name: "four-part dotted source with Work alias",
        id: "devin:crew-west.json:alice.json:work",
        label: "Office · Work",
        message: '503 reading "alice.json" and /creds/alice.json in work. Try again in work.',
        notice: 'Notice opening "alice.json" in work.',
        sources: decodeSources([makeSource("crew-west.json", "Office", "alice.json", "work")]),
        modes: ["reportOnly", "withSources"],
        expectHeading: "Devin · Office · Work",
        expectBodyKeep: [
          '503 reading "••••••" and /creds/•••••• in work. Try again in work.',
          'Notice opening "••••••" in work.',
        ],
        expectHidden: ["alice.json"],
      },
      {
        name: "dotted source with extensionless prefixed-opaque in work",
        id: "devin:crew.json:prefixed-opaque",
        label: "Office · Unrelated Alias",
        message:
          "503 reading prefixed-opaque in work. Error reading a response. Check the account rate.",
        notice: "Notice reading prefixed-opaque in work.",
        sources: decodeSources([makeSource("crew.json", "Office", "prefixed-opaque")]),
        modes: ["reportOnly", "withSources"],
        expectHeading: "Devin · Office · Unrelated Alias",
        expectBodyKeep: [
          "503 reading •••••• in work. Error reading a response. Check the account rate.",
          "Notice reading •••••• in work.",
        ],
        expectHidden: ["prefixed-opaque"],
      },
      {
        name: "raw literal percent opaque%3Aid.json preserves unrelated opaque:id.json",
        id: "devin:private · opaque%253Aid.json:work.json",
        label: "Office · private · opaque:id",
        message:
          "503 reading private · opaque%3Aid.json and private · opaque%253Aid.json beside private · opaque:id.json in work.json.",
        notice: "Notice reading private · opaque%3Aid.json beside private · opaque:id.json.",
        sources: decodeSources([
          makeSource("devin", "Office", "private · opaque%3Aid.json", "work.json"),
        ]),
        modes: ["reportOnly", "withSources"],
        expectHeading: "Devin · Office · private · opaque:id",
        expectBodyKeep: [
          "503 reading •••••• and •••••• beside private · opaque:id.json in work.json.",
          "Notice reading •••••• beside private · opaque:id.json.",
        ],
        expectHidden: ["opaque%3Aid", "opaque%253Aid"],
      },
      {
        name: "inverse raw colon opaque:id.json preserves unrelated opaque%253Aid.json",
        id: "devin:private · opaque%3Aid.json:work.json",
        label: "Office · private · opaque%253Aid",
        message:
          "503 reading private · opaque:id.json and private · opaque%3Aid.json beside private · opaque%253Aid.json in work.json.",
        notice: "Notice reading private · opaque:id.json beside private · opaque%253Aid.json.",
        sources: decodeSources([
          makeSource("devin", "Office", "private · opaque:id.json", "work.json"),
        ]),
        modes: ["reportOnly", "withSources"],
        expectHeading: "Devin · Office · private · opaque%253Aid",
        expectBodyKeep: [
          "503 reading •••••• and •••••• beside private · opaque%253Aid.json in work.json.",
          "Notice reading •••••• beside private · opaque%253Aid.json.",
        ],
        expectHidden: ["opaque:id", "opaque%3Aid"],
      },
    ];

    for (const [index, scenario] of scenarios.entries()) {
      for (const mode of scenario.modes) {
        const singleReport = makeDecodedReport(
          [{ id: scenario.id, label: scenario.label, message: scenario.message }],
          [scenario.notice],
        );
        const sourcesArg = mode === "withSources" ? scenario.sources : undefined;
        const item = usageLimitsBannerItem(
          `usage-limits:auth-iso:${index}:${mode}`,
          singleReport,
          envA,
          () => {},
          undefined,
          sourcesArg,
        );
        await screen.rerender(
          <div>
            <div data-testid="auth-desc">{item.description}</div>
            <div data-testid="auth-body">{item.children}</div>
          </div>,
        );
        const desc = screen.getByTestId("auth-desc").element().textContent ?? "";
        const body = screen.getByTestId("auth-body").element().textContent ?? "";
        expect(desc, `${scenario.name} (${mode}) heading`).toBe(scenario.expectHeading);
        for (const keep of scenario.expectBodyKeep) {
          expect(body, `${scenario.name} (${mode}) keep`).toContain(keep);
        }
        for (const hidden of scenario.expectHidden) {
          expect(desc, `${scenario.name} (${mode}) desc hide ${hidden}`).not.toContain(hidden);
          expect(body, `${scenario.name} (${mode}) body hide ${hidden}`).not.toContain(hidden);
        }
      }
    }

    // 3) Multi-account headings, report notices, email disclosure control, and preserved raw IDs/credits.
    const multiSources = decodeSources([
      makeSource("devin", "Office", "private-secret.json", "team@example.com"),
      makeSource("devin", "Office", "alice", "zone-1"),
      makeSource("hub", "Hub", "alice@example.com"),
    ]);
    const creditInput = {
      sourceId: UsageLimitSourceId.make("devin"),
      accountId: "private-secret.json",
      creditId: "cred-auth-1",
    } as const;
    const multiReport = makeDecodedReport(
      [
        {
          id: "devin:private-secret.json:team@example.com",
          label: "Office · private-secret",
          message: "503 reading private-secret.json in team@example.com.",
          resetCreditInput: creditInput,
        },
        {
          id: "devin:alice:zone-1",
          label: "Office · zone-1",
          message: "503 reading /creds/alice in zone-1.",
        },
        {
          id: "devin:hub:alice@example.com",
          label: "Hub · alice@example.com",
          message: "503 for alice@example.com in work.",
        },
      ],
      ["Batch reading private-secret.json and /creds/alice for alice@example.com."],
    );
    const multiBefore = multiReport.accounts.map((account) => ({
      id: account.id,
      resetCreditInput: account.resetCreditInput,
    }));
    const multiItem = usageLimitsBannerItem(
      "usage-limits:auth-multi",
      multiReport,
      envA,
      () => {},
      undefined,
      multiSources,
    );
    await screen.rerender(
      <div>
        <div data-testid="auth-multi-desc">{multiItem.description}</div>
        <div data-testid="auth-multi-body">{multiItem.children}</div>
      </div>,
    );
    expect(screen.getByTestId("auth-multi-desc").element().textContent).toBe("3 accounts");
    const multiBody = screen.getByTestId("auth-multi-body").element().textContent ?? "";
    expect(multiBody).toContain("Devin · Office");
    expect(multiBody).toContain("Devin · Office · zone-1");
    expect(multiBody).toContain("503 reading •••••• in TE.");
    expect(multiBody).toContain("503 reading /creds/•••••• in zone-1.");
    expect(multiBody).toContain("503 for AE in work.");
    expect(multiBody).toContain("Batch reading •••••• and /creds/•••••• for AE.");
    expect(multiBody).not.toContain("private-secret");
    expect(multiBody).not.toContain("alice@example.com");
    const emailToggle = screen.getByRole("button", { name: "Toggle account label visibility" });
    await expect.element(emailToggle).toBeVisible();
    (emailToggle.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    expect(screen.getByTestId("auth-multi-body").element().textContent).toContain(
      "alice@example.com",
    );
    expect(
      multiReport.accounts.map((account) => ({
        id: account.id,
        resetCreditInput: account.resetCreditInput,
      })),
    ).toEqual(multiBefore);

    // 4) In-memory batch cost check: linear source scan (once per batch, not once per report account).
    const sourceCount = 20;
    const batchAccounts: Array<{
      readonly id: string;
      readonly label: string;
      readonly message: string;
    }> = [];
    const readCounts = Array.from({ length: sourceCount }, () => 0);
    const spiedSources: UsageLimitSourceSnapshots = Array.from({ length: sourceCount }, (_, i) => {
      const sourceId = `src-${i}`;
      const accountId = `acct-${i}.json`;
      batchAccounts.push({
        id: `${sourceId}:${accountId}:ws-${i}`,
        label: `Source ${i} · acct-${i}`,
        message: `503 reading ${accountId} in ws-${i}.`,
      });
      const raw = decodeSources([makeSource(sourceId, `Source ${i}`, accountId, `ws-${i}`)])[0]!;
      const spied = { ...raw };
      Object.defineProperty(spied, "accounts", {
        enumerable: false,
        get() {
          readCounts[i] = (readCounts[i] ?? 0) + 1;
          return raw.accounts;
        },
      });
      return spied;
    });
    const batchReport = makeDecodedReport(batchAccounts);
    const summaries = devinComposerSummaries(batchReport, spiedSources);
    expect(summaries.size).toBe(sourceCount);
    expect(readCounts.reduce((sum, count) => sum + count, 0)).toBe(sourceCount);

    readCounts.fill(0);
    const sanitizer = devinReportNoticeSanitizer(batchReport, spiedSources);
    expect(sanitizer("503 reading acct-19.json in ws-19.")).toBe("503 reading •••••• in ws-19.");
    expect(readCounts.reduce((sum, count) => sum + count, 0)).toBe(sourceCount);

    // Web banner computes summaries once (reused by description and body) and sanitizes once across all rows.
    readCounts.fill(0);
    const batchBanner = usageLimitsBannerItem(
      "usage-limits:auth-batch-multi",
      batchReport,
      envA,
      () => {},
      undefined,
      spiedSources,
    );
    expect(readCounts.reduce((sum, count) => sum + count, 0)).toBe(sourceCount);
    await screen.rerender(
      <div>
        <div data-testid="batch-desc">{batchBanner.description}</div>
        <div data-testid="batch-body">{batchBanner.children}</div>
      </div>,
    );
    expect(screen.getByTestId("batch-desc").element().textContent).toBe("20 accounts");
    // 1 source pass for devinComposerSummaries + 1 source pass for devinReportNoticeSanitizer.
    expect(readCounts.reduce((sum, count) => sum + count, 0)).toBe(sourceCount * 2);
  });

  it("protects ambiguous report-only operands, attributable workspace aliases, parenthesized stems, and trimmed .json spacing", async () => {
    using _timers = fakeTimers({ now: Date.parse(checkedAt) });
    const envA = EnvironmentId.make("env-a");
    const decodeReport = Schema.decodeUnknownSync(UsageLimitsReport);
    const decodeSources = Schema.decodeUnknownSync(UsageLimitSourceSnapshots);
    const devinProvider = managedDevin({ instanceId: "acpRegistry_devin_auth_id", windows: [] });

    const makeSource = (
      sourceId: string,
      label: string,
      accountId: string,
      workspaceId?: string,
      options?: {
        readonly message?: string;
        readonly healthy?: boolean;
      },
    ) => ({
      id: sourceId,
      kind: "cliproxy" as const,
      label,
      checkedAt,
      accounts: [
        {
          id: accountId,
          ...(workspaceId !== undefined ? { workspaceId } : {}),
          driver: "acpRegistry",
          usageProviderKind: "devin" as const,
          usageLimits: {
            checkedAt,
            windows: options?.healthy
              ? [
                  {
                    id: "devin-daily",
                    kind: "session" as const,
                    label: "Daily",
                    usedPercent: 20,
                    resetsAt: "2026-04-12T18:00:00.000Z",
                  },
                ]
              : [],
            ...(options?.message !== undefined
              ? { unavailable: { reason: "probeFailed" as const, message: options.message } }
              : {}),
          },
        },
      ],
    });

    const makeDecodedReport = (
      accounts: ReadonlyArray<{
        readonly id: string;
        readonly label: string;
        readonly message?: string;
        readonly healthy?: boolean;
      }>,
      notices: readonly string[] = [],
    ): UsageLimitsReport =>
      decodeReport({
        createdAt: checkedAt,
        notices: [...notices],
        accounts: accounts.map((account) => ({
          id: account.id,
          driver: "acpRegistry",
          usageProviderKind: "devin",
          label: account.label,
          limits: {
            checkedAt,
            windows: account.healthy
              ? [
                  {
                    id: "devin-daily",
                    kind: "session",
                    label: "Daily",
                    usedPercent: 20,
                    resetsAt: "2026-04-12T18:00:00.000Z",
                  },
                ]
              : [],
            ...(account.message !== undefined
              ? { unavailable: { reason: "probeFailed", message: account.message } }
              : {}),
          },
        })),
      });

    await using screen = await render(<div />);

    // 1) Healthy collected accounts with 1 and 2 spaces before .json / .JSON must strip trimmed stems in headings.
    for (const [labelIdx, spec] of [
      { accountId: "private-secret .json", expectedLabel: "Office · private-secret " },
      { accountId: "private-secret  .JSON", expectedLabel: "Office · private-secret  " },
    ].entries()) {
      const healthySources = decodeSources([
        makeSource("devin", "Office", spec.accountId, "work.json", { healthy: true }),
      ]);
      const collected = collectProviderUsageLimits(
        devinProvider.instanceId,
        [devinProvider],
        healthySources,
        Date.parse(checkedAt),
      );
      expect(collected).not.toBeNull();
      const row = collected!.accounts.find((account) => !account.instanceId);
      expect(row).toBeDefined();
      expect(row!.label).toBe(spec.expectedLabel);
      const singleHealthyReport = decodeReport({
        createdAt: checkedAt,
        notices: [],
        accounts: [row!],
      });
      for (const mode of ["reportOnly", "withSources"] as const) {
        const item = usageLimitsBannerItem(
          `usage-limits:trimmed-healthy:${labelIdx}:${mode}`,
          singleHealthyReport,
          envA,
          () => {},
          undefined,
          mode === "withSources" ? healthySources : undefined,
        );
        await screen.rerender(
          <div>
            <div data-testid="trim-desc">{item.description}</div>
            <div data-testid="trim-body">{item.children}</div>
          </div>,
        );
        const desc = screen.getByTestId("trim-desc").element().textContent ?? "";
        expect(desc, `${spec.accountId} (${mode}) heading`).toBe("Devin · Office");
        expect(desc, `${spec.accountId} (${mode}) hide stem`).not.toContain("private-secret");
      }
    }

    // 2) Isolated single-account scenarios covering all three problem classes and controls.
    const scenarios: ReadonlyArray<{
      readonly name: string;
      readonly id: string;
      readonly label: string;
      readonly message: string;
      readonly notices: readonly string[];
      readonly sources?: UsageLimitSourceSnapshots;
      readonly modes: ReadonlyArray<"reportOnly" | "withSources">;
      readonly expectHeading: string;
      readonly expectBodyKeep: readonly string[];
      readonly expectHidden: readonly string[];
    }> = [
      {
        name: "ambiguous work.json without evidence keeps filename concealed",
        id: "devin:alice:work.json",
        label: "Office · work.json",
        message: "503 Try again in work.json.",
        notices: ["Notice Try again in work.json."],
        modes: ["reportOnly"],
        expectHeading: "Devin · Office",
        expectBodyKeep: ["503 Try again in ••••••.", "Notice Try again in ••••••."],
        expectHidden: ["work.json"],
      },
      {
        name: "ambiguous work.json with inline alice file operands preserves workspace alias",
        id: "devin:alice:work.json",
        label: "Office · work.json",
        message:
          "503 reading 'alice' and /creds/alice. 503 reading alice in work.json. Try again in work.json.",
        notices: ["Notice Try again in work.json."],
        sources: decodeSources([makeSource("devin", "Office", "alice", "work.json")]),
        modes: ["reportOnly", "withSources"],
        expectHeading: "Devin · Office · work.json",
        expectBodyKeep: [
          "503 reading '••••••' and /creds/••••••. 503 reading •••••• in work.json. Try again in work.json.",
          "Notice Try again in work.json.",
        ],
        expectHidden: ["alice"],
      },
      {
        name: "ambiguous zone-1 with inline alice operands preserves workspace alias",
        id: "devin:alice:zone-1",
        label: "Office · zone-1",
        message:
          '503 reading "alice" and /creds/alice. 503 reading alice. 503 reading alice in zone-1. Try again in zone-1.',
        notices: ["Notice opening /creds/alice in zone-1."],
        sources: decodeSources([makeSource("devin", "Office", "alice", "zone-1")]),
        modes: ["reportOnly", "withSources"],
        expectHeading: "Devin · Office · zone-1",
        expectBodyKeep: [
          '503 reading "••••••" and /creds/••••••. 503 reading ••••••. 503 reading •••••• in zone-1. Try again in zone-1.',
          "Notice opening /creds/•••••• in zone-1.",
        ],
        expectHidden: ["alice"],
      },
      {
        name: "ambiguous work.json with uniquely attributable standalone notice preserves workspace alias",
        id: "devin:alice:work.json",
        label: "Office · work.json",
        message: "503 Try again in work.json.",
        notices: ["Notice reading /creds/alice in work.json."],
        modes: ["reportOnly"],
        expectHeading: "Devin · Office · work.json",
        expectBodyKeep: [
          "503 Try again in work.json.",
          "Notice reading /creds/•••••• in work.json.",
        ],
        expectHidden: ["alice"],
      },
      {
        name: "ambiguous work.json with conflicting inline operands retains concealment and masks both",
        id: "devin:alice:work.json",
        label: "Office · work.json",
        message: "503 reading /creds/alice and /creds/work.json.",
        notices: [],
        modes: ["reportOnly"],
        expectHeading: "Devin · Office",
        expectBodyKeep: ["503 reading /creds/•••••• and /creds/••••••."],
        expectHidden: ["alice", "work.json"],
      },
      {
        name: "ambiguous work.json with conflicting standalone notice retains concealment and masks both",
        id: "devin:alice:work.json",
        label: "Office · work.json",
        message: "503 reading /creds/alice.",
        notices: ["Notice reading /creds/work.json."],
        modes: ["reportOnly"],
        expectHeading: "Devin · Office",
        expectBodyKeep: ["503 reading /creds/••••••.", "Notice reading /creds/••••••."],
        expectHidden: ["alice", "work.json"],
      },
      {
        name: "authoritative historical source overrides alice operand in report",
        id: "devin:alice:work.json",
        label: "Office · work.json",
        message: "503 reading /creds/alice in work.json.",
        notices: [],
        sources: decodeSources([makeSource("alice", "Office", "work.json")]),
        modes: ["withSources"],
        expectHeading: "Devin · Office",
        expectBodyKeep: ["503 reading /creds/alice in ••••••."],
        expectHidden: ["work.json"],
      },
      {
        name: "historical source alice with work stem preserves Office · alice and source prose",
        id: "devin:alice:work.json",
        label: "Office · alice · work",
        message: "503 reading work.json. From alice team.",
        notices: [],
        sources: decodeSources([makeSource("alice", "Office · alice", "work.json")]),
        modes: ["reportOnly", "withSources"],
        expectHeading: "Devin · Office · alice",
        expectBodyKeep: ["503 reading ••••••. From alice team."],
        expectHidden: ["work.json"],
      },
      {
        name: "unrelated alias conceals both names in reading alice in work.json without sources",
        id: "devin:alice:work.json",
        label: "Office · Personal",
        message: "503 reading alice in work.json.",
        notices: [],
        modes: ["reportOnly"],
        expectHeading: "Devin · Office · Personal",
        expectBodyKeep: ["503 reading •••••• in ••••••."],
        expectHidden: ["alice", "work.json"],
      },
      {
        name: "four-part short name protects a as file operand and preserves Error reading a response",
        id: "devin:hub:a:project.alpha.json",
        label: "Office · project.alpha",
        message:
          '503 reading "a" and /creds/a. 503 reading project.alpha.json. Error reading a response.',
        notices: [],
        modes: ["reportOnly"],
        expectHeading: "Devin · Office",
        expectBodyKeep: [
          '503 reading "••••••" and /creds/••••••. 503 reading ••••••. Error reading a response.',
        ],
        expectHidden: ['"a"', "/creds/a", "project.alpha"],
      },
      {
        name: "ambiguous alice suffix keeps Office and masks contextual work.json pair while preserving prose",
        id: "devin:alice:work.json",
        label: "Office · alice",
        message: '503 reading "work.json" and /creds/work.json (work). Try again in work.json.',
        notices: [],
        modes: ["reportOnly"],
        expectHeading: "Devin · Office",
        expectBodyKeep: [
          '503 reading "••••••" and /creds/•••••• (••••••). Try again in work.json.',
        ],
        expectHidden: ["alice"],
      },
      {
        name: "historical hub alpha.json retains full-filename concealment",
        id: "devin:hub:alpha.json",
        label: "Hub · alpha.json",
        message: "503 reading alpha.json.",
        notices: [],
        modes: ["reportOnly"],
        expectHeading: "Devin · Hub",
        expectBodyKeep: ["503 reading ••••••."],
        expectHidden: ["alpha.json"],
      },
      {
        name: "parenthesized bare stem pair masks both words and preserves explanations, mismatched parens, and spacing",
        id: "devin:hub:alice.json",
        label: "Office · alice",
        message:
          '503 reading alice.json (alice), "alice.json" (alice), alice.JSON (ALICE), alice.json (bob), and alice.json (permission denied). Error reading a response.',
        notices: ["Notice reading alice.json  (alice) and alice.json(alice)."],
        sources: decodeSources([makeSource("hub", "Office", "alice.json")]),
        modes: ["reportOnly", "withSources"],
        expectHeading: "Devin · Office",
        expectBodyKeep: [
          '503 reading •••••• (••••••), "••••••" (••••••), •••••• (••••••), •••••• (bob), and •••••• (permission denied). Error reading a response.',
          "Notice reading ••••••  (••••••) and ••••••(••••••).",
        ],
        expectHidden: ["alice"],
      },
      {
        name: "bare stem with space before .json stays contextual in prose and masks paired parenthetical",
        id: "devin:alice .json:work.json",
        label: "Office · alice ",
        message: "503 reading alice .json (alice). Contact alice in work.json.",
        notices: [],
        sources: decodeSources([makeSource("devin", "Office", "alice .json", "work.json")]),
        modes: ["reportOnly", "withSources"],
        expectHeading: "Devin · Office",
        expectBodyKeep: ["503 reading •••••• (••••••). Contact alice in work.json."],
        expectHidden: ["alice .json", "(alice)"],
      },
      {
        name: "spaced private-secret .json trims stem and preserves surrounding spaces in diagnostics",
        id: "devin:private-secret .json:work.json",
        label: "Office · private-secret ",
        message:
          "503 reading private-secret .json (private-secret) and private-secret  in work.json.",
        notices: ["Notice reading private-secret .json (permission denied)."],
        sources: decodeSources([
          makeSource("devin", "Office", "private-secret .json", "work.json"),
        ]),
        modes: ["reportOnly", "withSources"],
        expectHeading: "Devin · Office",
        expectBodyKeep: [
          "503 reading •••••• (••••••) and ••••••  in work.json.",
          "Notice reading •••••• (permission denied).",
        ],
        expectHidden: ["private-secret"],
      },
      {
        name: "two-space private-secret  .JSON trims stem and masks paired parenthetical",
        id: "devin:private-secret  .JSON:work.json",
        label: "Office · private-secret  ",
        message: "503 reading private-secret  .JSON (private-secret) in work.json.",
        notices: [],
        sources: decodeSources([
          makeSource("devin", "Office", "private-secret  .JSON", "work.json"),
        ]),
        modes: ["reportOnly", "withSources"],
        expectHeading: "Devin · Office",
        expectBodyKeep: ["503 reading •••••• (••••••) in work.json."],
        expectHidden: ["private-secret"],
      },
      {
        name: "composite raw literal percent spaced filename preserves single-pass escaping and pairs",
        id: "devin:private · opaque%253Aid .json:work.json",
        label: "Office · private · opaque%3Aid ",
        message:
          "503 reading private · opaque%3Aid .json (private · opaque%3Aid) and private · opaque%253Aid .json (private · opaque%3Aid) beside private · opaque:id .json (private · opaque:id) in work.json.",
        notices: [
          "Notice reading private · opaque%3Aid .json (private · opaque%253Aid) beside private · opaque:id .json.",
        ],
        sources: decodeSources([
          makeSource("devin", "Office", "private · opaque%3Aid .json", "work.json"),
        ]),
        modes: ["reportOnly", "withSources"],
        expectHeading: "Devin · Office",
        expectBodyKeep: [
          "503 reading •••••• (••••••) and •••••• (••••••) beside private · opaque:id .json (private · opaque:id) in work.json.",
          "Notice reading •••••• (••••••) beside private · opaque:id .json.",
        ],
        expectHidden: ["opaque%3Aid", "opaque%253Aid"],
      },
      {
        name: "escaped ambiguous literal percent promotes on raw operand without double-decoding colon",
        id: "devin:a%253Ab:zone-1",
        label: "Office · zone-1",
        message: '503 reading "a%3Ab". Try again in zone-1. Beside "a:b".',
        notices: [],
        modes: ["reportOnly"],
        expectHeading: "Devin · Office · zone-1",
        expectBodyKeep: ['503 reading "••••••". Try again in zone-1. Beside "a:b".'],
        expectHidden: ["a%3Ab", "a%253Ab"],
      },
      {
        name: "quoted Unix and Windows paths with matching stems mask both words and preserve explanations",
        id: "devin:hub:alice.json",
        label: "Office · alice",
        message:
          '503 reading "/creds/alice.json" (alice), "C:\\creds\\alice.json"(alice), "/creds/alice.json" (bob), and "/creds/alice.json" (permission denied).',
        notices: [
          "Notice reading '/creds/alice.json' (alice) and \"C:\\Users\\O'Brien\\alice.json\" ( alice ).",
        ],
        sources: decodeSources([makeSource("hub", "Office", "alice.json")]),
        modes: ["reportOnly", "withSources"],
        expectHeading: "Devin · Office",
        expectBodyKeep: [
          '503 reading "/creds/••••••" (••••••), "C:\\creds\\••••••"(••••••), "/creds/••••••" (bob), and "/creds/••••••" (permission denied).',
          "Notice reading '/creds/••••••' (••••••) and \"C:\\Users\\O'Brien\\••••••\" ( •••••• ).",
        ],
        expectHidden: ["alice"],
      },
      {
        name: "quoted paths with raw and escaped names preserve single-pass escaping",
        id: "devin:hub:alice%253A1.json",
        label: "Office · alice%3A1",
        message:
          '503 reading "/creds/alice%3A1.json" (alice%3A1), "C:\\creds\\alice%253A1.json"(alice%3A1), and "/creds/alice:1.json" (alice:1).',
        notices: ['Notice reading "/creds/alice%3A1.json" (alice%253A1).'],
        sources: decodeSources([makeSource("hub", "Office", "alice%3A1.json")]),
        modes: ["reportOnly", "withSources"],
        expectHeading: "Devin · Office",
        expectBodyKeep: [
          '503 reading "/creds/••••••" (••••••), "C:\\creds\\••••••"(••••••), and "/creds/alice:1.json" (alice:1).',
          'Notice reading "/creds/••••••" (••••••).',
        ],
        expectHidden: ["alice%3A1", "alice%253A1"],
      },
      {
        name: "conflicting adjacent parenthetical work.json(work) retains concealment and masks both",
        id: "devin:alice:work.json",
        label: "Office · work.json",
        message: "reading /creds/alice. reading work.json(work).",
        notices: [],
        modes: ["reportOnly"],
        expectHeading: "Devin · Office",
        expectBodyKeep: ["reading /creds/••••••. reading ••••••(••••••)."],
        expectHidden: ["alice", "work.json", "(work)"],
      },
      {
        name: "arbitrary quoted source prose does not authorize disclosing work.json",
        id: "devin:alice:work.json",
        label: "Office · work.json",
        message: 'Source "alice" did not respond.',
        notices: ['Source "alice" timed out.'],
        modes: ["reportOnly"],
        expectHeading: "Devin · Office",
        expectBodyKeep: ['Source "••••••" did not respond.', 'Source "••••••" timed out.'],
        expectHidden: ["alice", "work.json"],
      },
      {
        name: "clear quoted read and quoted path evidence for alice keeps genuine work.json workspace",
        id: "devin:alice:work.json",
        label: "Office · work.json",
        message: '503 reading "alice".',
        notices: ['Notice reading "/creds/alice".'],
        modes: ["reportOnly"],
        expectHeading: "Devin · Office · work.json",
        expectBodyKeep: ['503 reading "••••••".', 'Notice reading "/creds/••••••".'],
        expectHidden: ["alice"],
      },
      {
        name: "identical account and workspace components collapse into one primary account",
        id: "devin:private-secret:private-secret",
        label: "Office · private-secret",
        message: "503 reading private-secret in Office.",
        notices: ["Notice reading /creds/private-secret."],
        modes: ["reportOnly"],
        expectHeading: "Devin · Office",
        expectBodyKeep: ["503 reading •••••• in Office.", "Notice reading /creds/••••••."],
        expectHidden: ["private-secret"],
      },
      {
        name: "four-part prefix heading masks alice.json without evidence and preserves hub on unique evidence",
        id: "devin:hub:alice.json:work",
        label: "Office · hub",
        message: '503 reading /creds/hub and "/creds/alice.json" (alice).',
        notices: [],
        modes: ["reportOnly"],
        expectHeading: "Devin · Office",
        expectBodyKeep: ['503 reading /creds/•••••• and "/creds/••••••" (••••••).'],
        expectHidden: ["hub", "alice"],
      },
      {
        name: "four-part prefix heading preserves real hub context given unique alice.json evidence",
        id: "devin:hub:alice.json:work",
        label: "Office · hub",
        message: "503 reading /creds/alice.json (alice).",
        notices: ['Notice reading "/creds/alice.json" (alice).'],
        modes: ["reportOnly"],
        expectHeading: "Devin · Office · hub",
        expectBodyKeep: [
          "503 reading /creds/•••••• (••••••).",
          'Notice reading "/creds/••••••" (••••••).',
        ],
        expectHidden: ["alice"],
      },
      {
        name: "five-part prefix heading masks alice.json without evidence and preserves hub on unique evidence",
        id: "devin:main:hub:alice.json:work",
        label: "Office · hub",
        message: '503 reading /creds/hub and "/creds/alice.json" (alice).',
        notices: [],
        modes: ["reportOnly"],
        expectHeading: "Devin · Office",
        expectBodyKeep: ['503 reading /creds/•••••• and "/creds/••••••" (••••••).'],
        expectHidden: ["hub", "alice"],
      },
      {
        name: "five-part prefix heading preserves real hub context given unique standalone alice.json evidence",
        id: "devin:main:hub:alice.json:work",
        label: "Office · hub",
        message: "503 upstream timeout.",
        notices: ["Notice reading /creds/alice.json (alice)."],
        modes: ["reportOnly"],
        expectHeading: "Devin · Office · hub",
        expectBodyKeep: ["503 upstream timeout.", "Notice reading /creds/•••••• (••••••)."],
        expectHidden: ["alice"],
      },
      {
        name: "dotted prefix without explicit file evidence preserves filename-shaped workspace alias",
        id: "devin:hub.1:alice.json",
        label: "Office · alice.json",
        message: "503 upstream unavailable.",
        notices: [],
        modes: ["reportOnly"],
        expectHeading: "Devin · Office · alice.json",
        expectBodyKeep: ["503 upstream unavailable."],
        expectHidden: ["hub.1"],
      },
      {
        name: "dotted prefix with strong explicit /creds/alice.json evidence protects full filename in heading",
        id: "devin:hub.1:alice.json",
        label: "Office · alice.json",
        message: "503 reading /creds/alice.json.",
        notices: [],
        modes: ["reportOnly"],
        expectHeading: "Devin · Office",
        expectBodyKeep: ["503 reading /creds/••••••."],
        expectHidden: ["alice.json"],
      },
      {
        name: "dotted prefix with uniquely attributable standalone /creds/alice.json notice protects full filename in heading",
        id: "devin:hub.1:alice.json",
        label: "Office · alice.json",
        message: "503 upstream timeout.",
        notices: ['Notice reading "/creds/alice.json" (alice).'],
        modes: ["reportOnly"],
        expectHeading: "Devin · Office",
        expectBodyKeep: ["503 upstream timeout.", 'Notice reading "/creds/••••••" (••••••).'],
        expectHidden: ["alice"],
      },
      {
        name: "dotted prefix with matching original source always trusts source workspace alias",
        id: "devin:hub.1:alice.json",
        label: "Office · alice.json",
        message: "503 reading /creds/alice.json.",
        notices: [],
        sources: decodeSources([makeSource("devin", "Office", "hub.1", "alice.json")]),
        modes: ["withSources"],
        expectHeading: "Devin · Office · alice.json",
        expectBodyKeep: ["503 reading /creds/alice.json."],
        expectHidden: ["hub.1"],
      },
      {
        name: "genuine opaque-stem work.json workspace alias stays visible absent contrary file evidence",
        id: "devin:opaque-stem:work.json",
        label: "Office · work.json",
        message: "503 GET /v1/work failed. Try again in work.json.",
        notices: [],
        modes: ["reportOnly"],
        expectHeading: "Devin · Office · work.json",
        expectBodyKeep: ["503 GET /v1/•••••• failed. Try again in work.json."],
        expectHidden: ["opaque-stem"],
      },
    ];

    for (const [index, scenario] of scenarios.entries()) {
      for (const mode of scenario.modes) {
        const singleReport = makeDecodedReport(
          [{ id: scenario.id, label: scenario.label, message: scenario.message }],
          scenario.notices,
        );
        const item = usageLimitsBannerItem(
          `usage-limits:disp-iso:${index}:${mode}`,
          singleReport,
          envA,
          () => {},
          undefined,
          mode === "withSources" ? scenario.sources : undefined,
        );
        await screen.rerender(
          <div>
            <div data-testid="disp-desc">{item.description}</div>
            <div data-testid="disp-body">{item.children}</div>
          </div>,
        );
        const desc = screen.getByTestId("disp-desc").element().textContent ?? "";
        const body = screen.getByTestId("disp-body").element().textContent ?? "";
        expect(desc, `${scenario.name} (${mode}) heading`).toBe(scenario.expectHeading);
        for (const keep of scenario.expectBodyKeep) {
          expect(body, `${scenario.name} (${mode}) keep`).toContain(keep);
        }
        for (const hidden of scenario.expectHidden) {
          expect(desc, `${scenario.name} (${mode}) desc hide ${hidden}`).not.toContain(hidden);
          expect(body, `${scenario.name} (${mode}) body hide ${hidden}`).not.toContain(hidden);
        }
      }
    }

    // 3) Duplicate-owner standalone notice and sibling-row isolation checks.
    const dupOwnerReport = makeDecodedReport(
      [
        {
          id: "devin:alice:work.json",
          label: "Office · work.json",
          message: "503 Try again in work.json.",
        },
        {
          id: "devin:alice:zone-1",
          label: "Office · zone-1",
          message: "503 Try again in zone-1.",
        },
      ],
      ["Notice reading /creds/alice."],
    );
    const dupItem = usageLimitsBannerItem("usage-limits:dup-owner", dupOwnerReport, envA, () => {});
    await screen.rerender(<div data-testid="dup-body">{dupItem.children}</div>);
    const dupBody = screen.getByTestId("dup-body").element().textContent ?? "";
    expect(dupBody).toContain("Devin · Office (1)");
    expect(dupBody).toContain("Devin · Office (2)");
    expect(dupBody).toContain("Notice reading /creds/••••••.");
    expect(dupBody).not.toContain("alice");
    expect(dupBody).not.toContain("work.json");
    expect(dupBody).not.toContain("zone-1");

    const siblingIsolationReport = makeDecodedReport([
      {
        id: "devin:alice:work.json",
        label: "Office · work.json",
        message: "503 Try again in work.json.",
      },
      {
        id: "devin:alice:zone-1",
        label: "Office · zone-1",
        message: "503 reading /creds/alice. Try again in zone-1.",
      },
    ]);
    const siblingItem = usageLimitsBannerItem(
      "usage-limits:sibling-iso",
      siblingIsolationReport,
      envA,
      () => {},
    );
    await screen.rerender(<div data-testid="sibling-body">{siblingItem.children}</div>);
    const siblingBody = screen.getByTestId("sibling-body").element().textContent ?? "";
    expect(siblingBody).toContain("Devin · Office · zone-1");
    expect(siblingBody).toContain("503 reading /creds/••••••. Try again in zone-1.");
    expect(siblingBody).not.toContain("Devin · Office · work.json");
    expect(siblingBody).not.toContain("alice");
    expect(siblingBody).not.toContain("work.json");

    // Multi-row standalone notice mentioning two rows must not promote either row.
    const multiRowNoticeReport = makeDecodedReport(
      [
        {
          id: "devin:alice:work.json",
          label: "Office · work.json",
          message: "503 Try again in work.json.",
        },
        {
          id: "devin:bob:other",
          label: "Office · Other",
          message: "503 upstream failed.",
        },
      ],
      ["Notice reading /creds/alice and /creds/bob."],
    );
    const multiNoticeItem = usageLimitsBannerItem(
      "usage-limits:multi-row-notice",
      multiRowNoticeReport,
      envA,
      () => {},
    );
    await screen.rerender(<div data-testid="multi-notice-body">{multiNoticeItem.children}</div>);
    const multiNoticeBody = screen.getByTestId("multi-notice-body").element().textContent ?? "";
    expect(multiNoticeBody).toContain("Notice reading /creds/•••••• and /creds/••••••.");
    expect(multiNoticeBody).not.toContain("Devin · Office · work.json");
    expect(multiNoticeBody).not.toContain("alice");
    expect(multiNoticeBody).not.toContain("work.json");

    // Standalone notice shared with an unmatched source account must not promote the ambiguous row.
    const unmatchedSource = decodeSources([makeSource("other", "Other", "alice", "other-ws")]);
    const sharedSourceNoticeReport = makeDecodedReport(
      [
        {
          id: "devin:alice:work.json",
          label: "Office · work.json",
          message: "503 Try again in work.json.",
        },
      ],
      ["Notice reading /creds/alice."],
    );
    const sharedSourceItem = usageLimitsBannerItem(
      "usage-limits:shared-source-notice",
      sharedSourceNoticeReport,
      envA,
      () => {},
      undefined,
      unmatchedSource,
    );
    await screen.rerender(
      <div>
        <div data-testid="shared-src-desc">{sharedSourceItem.description}</div>
        <div data-testid="shared-src-body">{sharedSourceItem.children}</div>
      </div>,
    );
    expect(screen.getByTestId("shared-src-desc").element().textContent).toBe("Devin · Office");
    expect(screen.getByTestId("shared-src-body").element().textContent).toContain(
      "Notice reading /creds/••••••.",
    );
    expect(screen.getByTestId("shared-src-body").element().textContent).not.toContain("work.json");
  });

  it("renders direct and ACP Devin pools without duplicate keys, attributes simultaneous warnings per driver, and masks quoted path pairs on external cards", async () => {
    const envA = EnvironmentId.make("env-pooled-cross");
    const directDevinDriver = ProviderDriverKind.make("devin");
    const acpRegistryDriver = ProviderDriverKind.make("acpRegistry");
    const dailyResetsAt = "2026-10-25T20:00:00.000Z";
    const baseWindow = {
      id: DEVIN_DAILY_WINDOW_ID,
      kind: "session" as const,
      label: "Daily",
      usedPercent: 30,
      resetsAt: dailyResetsAt,
    };

    const makeDevinProvider = (
      id: string,
      driver: ProviderDriverKind,
      displayName: string,
      limits: ServerProvider["usageLimits"],
    ): ServerProvider => ({
      instanceId: ProviderInstanceId.make(id),
      driver,
      usageProviderKind: "devin",
      displayName,
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated", email: "shared@example.com" },
      checkedAt,
      models: [],
      slashCommands: [],
      skills: [],
      usageLimits: limits,
    });

    const directHealthy = makeDevinProvider("devin-studio", directDevinDriver, "Studio", {
      checkedAt,
      windows: [{ ...baseWindow, usedPercent: 20 }],
    });
    const acpHealthy = makeDevinProvider("acp-projects", acpRegistryDriver, "Projects", {
      checkedAt,
      windows: [{ ...baseWindow, usedPercent: 55 }],
    });
    const directFailed = makeDevinProvider("devin-studio-fail", directDevinDriver, "Studio Fail", {
      checkedAt: "2026-10-25T16:01:00.000Z",
      unavailable: { reason: "probeFailed", message: "Studio 503." },
      windows: [],
    });
    const acpFailed = makeDevinProvider("acp-projects-fail", acpRegistryDriver, "Projects Fail", {
      checkedAt: "2026-10-25T16:01:00.000Z",
      unavailable: { reason: "probeFailed", message: "Projects 504." },
      windows: [],
    });
    const externalCard: ServerProvider = {
      instanceId: ProviderInstanceId.make("ext-quoted-card"),
      driver: ProviderDriverKind.make("kiro"),
      displayName: "Ext Card",
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt,
      models: [],
      slashCommands: [],
      skills: [],
      usageLimits: {
        checkedAt,
        windows: [],
        unavailable: {
          reason: "probeFailed",
          message:
            'External 503 reading "/creds/alice.json" (alice) and "/creds/alice.json" (bob).',
        },
        externalUsage: {
          url: "https://example.com/usage",
          label: "Ext Dashboard",
        },
      },
    };
    const decodeSources = Schema.decodeUnknownSync(UsageLimitSourceSnapshots);
    const sources = decodeSources([
      {
        id: UsageLimitSourceId.make("hub-alice"),
        kind: "cliproxy",
        label: "Hub Alice",
        checkedAt,
        accounts: [
          {
            id: "alice.json",
            driver: acpRegistryDriver,
            usageProviderKind: "devin",
            usageLimits: {
              checkedAt,
              windows: [{ ...baseWindow, usedPercent: 40 }],
            },
          },
        ],
      },
    ]);

    const presentations = new Map([
      [
        envA,
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [directHealthy, acpHealthy, directFailed, acpFailed, externalCard],
            usageLimitSources: sources,
          },
        },
      ],
    ]);

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await using screen = await render(
        <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
      );
      const text = screen.container.textContent ?? "";
      expect(text).toContain("Studio: Studio 503.");
      expect(text).toContain("Projects: Projects 504.");
      expect(text).not.toContain("Projects: Studio 503.");
      expect(text).toContain(
        'External 503 reading "/creds/••••••" (••••••) and "/creds/••••••" (bob).',
      );
      expect(text).not.toContain("alice");
      const duplicateKeyWarnings = errorSpy.mock.calls.filter((args) =>
        args.some(
          (arg) => typeof arg === "string" && arg.includes("two children with the same key"),
        ),
      );
      expect(duplicateKeyWarnings).toEqual([]);
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe("UsageLimits reset-credit route confirmation invalidation", () => {
  interface ConsumeCall {
    readonly environmentId: EnvironmentId;
    readonly input: ProviderConsumeResetCreditInput;
  }

  function setupResetCreditMocks(grantedEnvironments: readonly EnvironmentId[]) {
    const consumeCalls: ConsumeCall[] = [];
    const scopes = new Map<EnvironmentId, Set<string>>(
      grantedEnvironments.map((id) => [id, new Set<string>([AuthProvidersManageScope])]),
    );
    resetCreditHarness.scopesByEnvironment = scopes;
    resetCreditHarness.consume = async (payload) => {
      consumeCalls.push(payload as ConsumeCall);
      return { _tag: "Success", value: { outcome: "reset" } };
    };
    return {
      consumeCalls,
      setScope(environmentId: EnvironmentId, granted: boolean) {
        if (granted) {
          scopes.set(environmentId, new Set<string>([AuthProvidersManageScope]));
        } else {
          scopes.set(environmentId, new Set<string>());
        }
      },
      [Symbol.dispose]() {
        resetCreditHarness.scopesByEnvironment = null;
        resetCreditHarness.consume = null;
      },
    };
  }

  function makeCodexProvider(options: {
    readonly instanceId: string;
    readonly displayName: string;
    readonly checkedAt: string;
    readonly usedPercent?: number;
    readonly windowless?: boolean;
    readonly availableCount: number;
  }): ServerProvider {
    return {
      instanceId: ProviderInstanceId.make(options.instanceId),
      driver: ProviderDriverKind.make("codex"),
      displayName: options.displayName,
      enabled: true,
      installed: true,
      version: "0.164.0",
      status: "ready",
      auth: { status: "authenticated", email: "alice@example.com" },
      checkedAt: options.checkedAt,
      models: [],
      slashCommands: [],
      skills: [],
      usageLimits: {
        checkedAt: options.checkedAt,
        windows: options.windowless
          ? []
          : [
              {
                id: "session",
                kind: "session",
                label: "5-hour",
                usedPercent: options.usedPercent ?? 40,
                resetsAt: "2026-10-25T19:00:00.000Z",
                windowDurationMins: 300,
              },
            ],
        resetCredits: { availableCount: options.availableCount },
      },
    };
  }

  it("invalidates open confirmation when a fresher windowless reading moves redemption to another environment, and dispatches only after fresh consent", async () => {
    const envA = EnvironmentId.make("env-a");
    const envB = EnvironmentId.make("env-b");
    const t1 = "2026-10-25T16:00:00.000Z";
    const t2 = "2026-10-25T16:05:00.000Z";
    using harness = setupResetCreditMocks([envA, envB]);

    const initialPresentations = new Map([
      [
        envA,
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [
              makeCodexProvider({
                instanceId: "codex",
                displayName: "Codex",
                checkedAt: t1,
                availableCount: 2,
              }),
            ],
          },
        },
      ],
    ]);

    await using screen = await render(
      <UsageLimitsPooled presentations={initialPresentations} now={Date.parse(t1)} />,
    );

    const meter = screen.getByRole("button", { name: /Codex: 60% left/i });
    await meter.click();
    const popover = page.getByRole("dialog");
    await expect.element(popover).toBeVisible();
    await popover.getByRole("button", { name: "Use reset" }).click();

    const confirmDialog = page.getByRole("alertdialog");
    await expect.element(confirmDialog).toBeVisible();
    await expect.element(confirmDialog.getByText("Use a reset credit?")).toBeVisible();

    const movedPresentations = new Map([
      [
        envA,
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [
              makeCodexProvider({
                instanceId: "codex",
                displayName: "Codex",
                checkedAt: t1,
                availableCount: 2,
              }),
            ],
          },
        },
      ],
      [
        envB,
        {
          entry: { target: { label: "Laptop" } },
          serverConfig: {
            providers: [
              makeCodexProvider({
                instanceId: "codex_work",
                displayName: "Codex Work",
                checkedAt: t2,
                windowless: true,
                availableCount: 3,
              }),
            ],
          },
        },
      ],
    ]);

    await screen.rerender(
      <UsageLimitsPooled presentations={movedPresentations} now={Date.parse(t2)} />,
    );

    await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
    expect(harness.consumeCalls).toEqual([]);

    // Moving back to the original route must not resurrect the invalidated dialog.
    await screen.rerender(
      <UsageLimitsPooled presentations={initialPresentations} now={Date.parse(t2)} />,
    );
    await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
    expect(harness.consumeCalls).toEqual([]);

    // Restore the moved route and verify fresh consent dispatches the exact new destination.
    await screen.rerender(
      <UsageLimitsPooled presentations={movedPresentations} now={Date.parse(t2)} />,
    );

    const stableMeter = screen.getByRole("button", { name: /Codex: 60% left/i });
    await stableMeter.click();
    const nextPopover = page.getByRole("dialog");
    await expect.element(nextPopover).toBeVisible();
    await expect.element(nextPopover.getByText("3 banked")).toBeVisible();
    await nextPopover.getByRole("button", { name: "Use reset" }).click();

    const freshDialog = page.getByRole("alertdialog");
    await expect.element(freshDialog).toBeVisible();
    await freshDialog.getByRole("button", { name: "Use credit" }).click();

    await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
    expect(harness.consumeCalls).toEqual([
      {
        environmentId: envB,
        input: { instanceId: ProviderInstanceId.make("codex_work") },
      },
    ]);
    await expect
      .element(screen.getByRole("status"))
      .toHaveTextContent("Codex Reset applied. Your windows have cleared.");
  });

  it("keeps equal-route confirmation open across ordinary rerenders, supports cancel, and invalidates same-environment native and popover route changes", async () => {
    const envA = EnvironmentId.make("env-same");
    const envB = EnvironmentId.make("env-popover");
    const t1 = "2026-10-25T16:00:00.000Z";
    const t2 = "2026-10-25T16:02:00.000Z";
    const t3 = "2026-10-25T16:05:00.000Z";
    const t4 = "2026-10-25T16:08:00.000Z";
    using harness = setupResetCreditMocks([envA, envB]);

    const initialPresentations = new Map([
      [
        envA,
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [
              makeCodexProvider({
                instanceId: "codex",
                displayName: "Codex",
                checkedAt: t1,
                usedPercent: 40,
                availableCount: 2,
              }),
            ],
          },
        },
      ],
    ]);

    await using screen = await render(
      <UsageLimitsPooled presentations={initialPresentations} now={Date.parse(t1)} />,
    );

    await screen.getByRole("button", { name: /Codex: 60% left/i }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Use reset" }).click();
    await expect.element(page.getByRole("alertdialog")).toBeVisible();

    // Ordinary rerender with fresh equal route inputs keeps the dialog open.
    const ordinaryUpdate = new Map([
      [
        envA,
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [
              makeCodexProvider({
                instanceId: "codex",
                displayName: "Codex",
                checkedAt: t2,
                usedPercent: 45,
                availableCount: 2,
              }),
            ],
          },
        },
      ],
    ]);
    await screen.rerender(
      <UsageLimitsPooled presentations={ordinaryUpdate} now={Date.parse(t2)} />,
    );
    await expect.element(page.getByRole("alertdialog")).toBeVisible();

    // Cancellation closes without dispatching.
    await page.getByRole("alertdialog").getByRole("button", { name: "Cancel" }).click();
    await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
    expect(harness.consumeCalls).toEqual([]);

    // Reopen confirmation, then change native instanceId within the same environment.
    await screen.getByRole("button", { name: /Codex: 55% left/i }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Use reset" }).click();
    await expect.element(page.getByRole("alertdialog")).toBeVisible();

    const sameEnvMoved = new Map([
      [
        envA,
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [
              makeCodexProvider({
                instanceId: "codex",
                displayName: "Codex",
                checkedAt: t2,
                usedPercent: 45,
                availableCount: 2,
              }),
              makeCodexProvider({
                instanceId: "codex_alt",
                displayName: "Codex Alt",
                checkedAt: t3,
                windowless: true,
                availableCount: 3,
              }),
            ],
          },
        },
      ],
    ]);
    await screen.rerender(<UsageLimitsPooled presentations={sameEnvMoved} now={Date.parse(t3)} />);
    await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
    expect(harness.consumeCalls).toEqual([]);

    // Open popover, move route to another environment while popover is open -> popover closes cleanly.
    await screen.getByRole("button", { name: /Codex: 55% left/i }).click();
    await expect.element(page.getByRole("dialog")).toBeVisible();

    const crossEnvMovedWhilePopoverOpen = new Map([
      ...sameEnvMoved,
      [
        envB,
        {
          entry: { target: { label: "Laptop" } },
          serverConfig: {
            providers: [
              makeCodexProvider({
                instanceId: "codex_remote",
                displayName: "Codex Remote",
                checkedAt: t4,
                windowless: true,
                availableCount: 4,
              }),
            ],
          },
        },
      ],
    ]);
    await screen.rerender(
      <UsageLimitsPooled presentations={crossEnvMovedWhilePopoverOpen} now={Date.parse(t4)} />,
    );
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();

    await screen.getByRole("button", { name: /Codex: 55% left/i }).click();
    const reopenedPopover = page.getByRole("dialog");
    await expect.element(reopenedPopover).toBeVisible();
    await expect.element(reopenedPopover.getByText("4 banked")).toBeVisible();
    await reopenedPopover.getByRole("button", { name: "Use reset" }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Use credit" }).click();

    expect(harness.consumeCalls).toEqual([
      {
        environmentId: envB,
        input: { instanceId: ProviderInstanceId.make("codex_remote") },
      },
    ]);
  });

  it("invalidates ResetCredits confirmation on native/hub source, account, and credit changes and enforces permission recheck", async () => {
    const envA = EnvironmentId.make("env-banner-a");
    const envB = EnvironmentId.make("env-banner-b");
    const now1 = Date.parse("2026-10-25T16:00:00.000Z");
    const now2 = Date.parse("2026-10-25T16:01:00.000Z");
    const credits = { availableCount: 2 };
    using harness = setupResetCreditMocks([envA, envB]);

    const nativeInput: ProviderConsumeResetCreditInput = {
      instanceId: ProviderInstanceId.make("codex"),
    };
    const hub1: ProviderConsumeResetCreditInput = {
      sourceId: UsageLimitSourceId.make("hub-1"),
      accountId: "acct-1",
      creditId: "cred-1",
    };
    const hubDiffCredit: ProviderConsumeResetCreditInput = {
      sourceId: UsageLimitSourceId.make("hub-1"),
      accountId: "acct-1",
      creditId: "cred-2",
    };
    const hubDiffAccount: ProviderConsumeResetCreditInput = {
      sourceId: UsageLimitSourceId.make("hub-1"),
      accountId: "acct-2",
      creditId: "cred-2",
    };
    const hubDiffSource: ProviderConsumeResetCreditInput = {
      sourceId: UsageLimitSourceId.make("hub-2"),
      accountId: "acct-2",
      creditId: "cred-2",
    };

    await using screen = await render(
      <ResetCredits environmentId={envA} input={nativeInput} credits={credits} now={now1} />,
    );

    // Open confirmation on native input; ordinary equal-input rerender keeps it open.
    await screen.getByRole("button", { name: "Use reset" }).click();
    await expect.element(page.getByRole("alertdialog")).toBeVisible();
    await screen.rerender(
      <ResetCredits
        environmentId={envA}
        input={{ instanceId: ProviderInstanceId.make("codex") }}
        credits={{ availableCount: 2 }}
        now={now2}
      />,
    );
    await expect.element(page.getByRole("alertdialog")).toBeVisible();

    // Native -> hub in same environment invalidates open confirmation.
    await screen.rerender(
      <ResetCredits environmentId={envA} input={hub1} credits={credits} now={now2} />,
    );
    await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();

    // Hub creditId change invalidates open confirmation.
    await screen.getByRole("button", { name: "Use reset" }).click();
    await expect.element(page.getByRole("alertdialog")).toBeVisible();
    await screen.rerender(
      <ResetCredits environmentId={envA} input={hubDiffCredit} credits={credits} now={now2} />,
    );
    await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();

    // Hub accountId change invalidates open confirmation.
    await screen.getByRole("button", { name: "Use reset" }).click();
    await expect.element(page.getByRole("alertdialog")).toBeVisible();
    await screen.rerender(
      <ResetCredits environmentId={envA} input={hubDiffAccount} credits={credits} now={now2} />,
    );
    await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();

    // Hub sourceId change invalidates open confirmation.
    await screen.getByRole("button", { name: "Use reset" }).click();
    await expect.element(page.getByRole("alertdialog")).toBeVisible();
    await screen.rerender(
      <ResetCredits environmentId={envA} input={hubDiffSource} credits={credits} now={now2} />,
    );
    await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();

    // Environment change on identical hub input invalidates open confirmation.
    await screen.getByRole("button", { name: "Use reset" }).click();
    await expect.element(page.getByRole("alertdialog")).toBeVisible();
    await screen.rerender(
      <ResetCredits environmentId={envB} input={hubDiffSource} credits={credits} now={now2} />,
    );
    await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();

    // Permission recheck at submit time blocks dispatch if scope is revoked while dialog is open.
    await screen.getByRole("button", { name: "Use reset" }).click();
    await expect.element(page.getByRole("alertdialog")).toBeVisible();
    harness.setScope(envB, false);
    await page.getByRole("alertdialog").getByRole("button", { name: "Use credit" }).click();
    await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
    expect(harness.consumeCalls).toEqual([]);

    // Restoring scope and giving fresh consent dispatches the exact destination.
    harness.setScope(envB, true);
    await screen.rerender(
      <ResetCredits environmentId={envB} input={hubDiffSource} credits={credits} now={now2} />,
    );
    await screen.getByRole("button", { name: "Use reset" }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Use credit" }).click();
    await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();

    expect(harness.consumeCalls).toEqual([
      {
        environmentId: envB,
        input: hubDiffSource,
      },
    ]);
    await expect
      .element(screen.getByText("Reset applied. Your windows have cleared."))
      .toBeVisible();
  });
});
