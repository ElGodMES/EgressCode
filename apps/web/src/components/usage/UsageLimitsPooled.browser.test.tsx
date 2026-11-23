import {
  EnvironmentId,
  officialAcpRegistryIconUrlForAgentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type UsageLimitsReport,
} from "@egresscode/contracts";
import { CHATGPT_USAGE_URL, DEVIN_RATE_LIMIT_WINDOW_ID } from "@egresscode/shared/usageLimits";
import { describe, expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { usageLimitsBannerItem } from "../chat/ComposerUsageLimits";
import { UsageLimitsPooled } from "./UsageLimitsPooled";

const checkedAt = "2026-10-25T16:00:00.000Z";
const devinIconUrl = officialAcpRegistryIconUrlForAgentId("devin") ?? undefined;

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
  readonly usedPercent: number;
  readonly resetsAt?: string;
  readonly iconUrl?: string | undefined;
}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(options.instanceId ?? "acpRegistry_devin"),
    driver: ProviderDriverKind.make("acpRegistry"),
    displayName: options.displayName ?? "Devin",
    ...(options.iconUrl ? { iconUrl: options.iconUrl } : {}),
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
      checkedAt,
      windows: [
        {
          id: DEVIN_RATE_LIMIT_WINDOW_ID,
          kind: "session",
          label: "Rate limit",
          usedPercent: options.usedPercent,
          ...(options.resetsAt ? { resetsAt: options.resetsAt } : {}),
        },
      ],
    },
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

describe("UsageLimitsPooled Devin rate-limit card", () => {
  it("renders Devin heading, Devin bar color, and active status copy without ACP Registry label", async () => {
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [managedDevin({ usedPercent: 0, iconUrl: devinIconUrl })],
          },
        },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
    );

    await expect.element(screen.getByRole("heading", { name: "Devin" })).toBeVisible();
    expect(screen.container.textContent).not.toContain("ACP Registry");
    await expect.element(screen.getByText("Rate limit")).toBeVisible();
    await expect.element(screen.getByText("100%").first()).toBeVisible();
    await expect
      .element(screen.getByText("Requests are not currently rate limited."))
      .toBeVisible();

    const fill = screen.container.querySelector('[style*="rgb(49, 124, 255)"]');
    expect(fill).not.toBeNull();
  });

  it("renders rate-limited status copy and reset countdown when Devin is limited", async () => {
    const resetsAt = "2026-10-25T16:10:00.000Z";
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [managedDevin({ usedPercent: 100, resetsAt })],
          },
        },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
    );

    await expect.element(screen.getByRole("heading", { name: "Devin" })).toBeVisible();
    expect(screen.container.textContent).not.toContain("ACP Registry");
    await expect.element(screen.getByText("0%").first()).toBeVisible();
    await expect
      .element(screen.getByText("Requests are blocked until the limit resets."))
      .toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: /Devin: 0% left, resets in 10m/i }))
      .toBeVisible();
  });
});

describe("ComposerUsageLimits Devin banner", () => {
  it("labels Devin without ACP Registry and shows active vs rate-limited details", async () => {
    const resetsAt = "2026-10-25T16:10:00.000Z";
    const limitedReport: UsageLimitsReport = {
      createdAt: checkedAt,
      accounts: [
        {
          id: "acpRegistry_devin",
          driver: ProviderDriverKind.make("acpRegistry"),
          label: "Devin [acpRegistry_devin]",
          instanceId: ProviderInstanceId.make("acpRegistry_devin"),
          displayName: "Devin",
          limits: {
            checkedAt,
            windows: [
              {
                id: DEVIN_RATE_LIMIT_WINDOW_ID,
                kind: "session",
                label: "Rate limit",
                usedPercent: 100,
                resetsAt,
              },
            ],
          },
        },
      ],
      notices: [],
    };
    const limitedItem = usageLimitsBannerItem(
      "usage-limits:devin-limited",
      limitedReport,
      EnvironmentId.make("desk"),
      () => {},
    );
    await using screen = await render(
      <div>
        <div data-testid="description">{limitedItem.description}</div>
        <div>{limitedItem.children}</div>
      </div>,
    );

    await expect.element(screen.getByTestId("description")).toHaveTextContent("Devin");
    expect(screen.container.textContent).not.toContain("ACP Registry");
    await expect.element(screen.getByText("Rate limit")).toBeVisible();
    await expect.element(screen.getByText("0% left")).toBeVisible();
    await expect.element(screen.getByText("resets in 10m")).toBeVisible();
    await expect
      .element(screen.getByText("Requests are blocked until the limit resets."))
      .toBeVisible();

    const activeReport: UsageLimitsReport = {
      createdAt: checkedAt,
      accounts: [
        {
          id: "acpRegistry_devin_work",
          driver: ProviderDriverKind.make("acpRegistry"),
          label: "Devin Work [acpRegistry_devin_work]",
          instanceId: ProviderInstanceId.make("acpRegistry_devin_work"),
          displayName: "Devin Work",
          limits: {
            checkedAt,
            windows: [
              {
                id: DEVIN_RATE_LIMIT_WINDOW_ID,
                kind: "session",
                label: "Rate limit",
                usedPercent: 0,
              },
            ],
          },
        },
      ],
      notices: [],
    };
    const activeItem = usageLimitsBannerItem(
      "usage-limits:devin-active",
      activeReport,
      EnvironmentId.make("desk"),
      () => {},
    );
    await screen.rerender(
      <div>
        <div data-testid="description">{activeItem.description}</div>
        <div>{activeItem.children}</div>
      </div>,
    );

    await expect.element(screen.getByTestId("description")).toHaveTextContent("Devin · Devin Work");
    expect(screen.container.textContent).not.toContain("ACP Registry");
    await expect.element(screen.getByText("100% left")).toBeVisible();
    await expect
      .element(screen.getByText("Requests are not currently rate limited."))
      .toBeVisible();
  });
});
