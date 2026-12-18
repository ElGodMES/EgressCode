import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import type { ModelTotals } from "@egresscode/shared/usageMerge";

import { render } from "../../../test/render";
import { UsageModelDialog } from "./UsageModelDialog";

const EMPTY_WINDOW = {
  days: [],
  hours: [],
  resolution: "day" as const,
  timeZone: "UTC",
  referenceTime: undefined,
  hour12: false,
};

function makeModel(overrides: Partial<ModelTotals> = {}): ModelTotals {
  return {
    model: "claude-sonnet-4-5",
    provider: "claude",
    costUsd: 2,
    totalTokens: 1_000_000,
    tokens: {
      uncachedInputTokens: 100_000,
      cachedInputTokens: 900_000,
      cacheCreationTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
    },
    records: 1,
    unpricedRecords: 0,
    unpricedTokens: 0,
    costShare: 1,
    tokenShare: 1,
    ...overrides,
  };
}

describe("UsageModelDialog", () => {
  it("exposes each stat as its own label and value to screen readers", async () => {
    await using _screen = await render(
      <UsageModelDialog
        model={makeModel()}
        environments={[]}
        metric="cost"
        chartWindow={EMPTY_WINDOW}
        onSetPrice={() => {}}
        onClose={() => {}}
      />,
    );

    const dialog = page.getByRole("dialog");
    for (const [label, value] of [
      ["Cost", "$2.00"],
      ["Tokens", "1M"],
      ["Per 1M tokens", "$2.00"],
      ["Cache hit", "90.0%"],
    ] as const) {
      await expect
        .element(dialog.getByRole("term").getByText(label, { exact: true }))
        .toBeVisible();
      await expect
        .element(dialog.getByRole("definition").getByText(value, { exact: true }).first())
        .toBeVisible();
    }
    expect(dialog.getByRole("status").elements()).toEqual([]);
  });

  it("keeps explicit free models at $0.00 without an unpriced warning badge", async () => {
    await using _screen = await render(
      <UsageModelDialog
        model={makeModel({ model: "deepseek-v4.1-flash-free", provider: "opencode", costUsd: 0 })}
        environments={[]}
        metric="cost"
        chartWindow={EMPTY_WINDOW}
        onSetPrice={() => {}}
        onClose={() => {}}
      />,
    );

    const dialog = page.getByRole("dialog");
    await expect.element(dialog.getByRole("definition").getByText("$0.00").first()).toBeVisible();
    expect(dialog.getByRole("status").elements()).toEqual([]);
    expect(dialog.getByRole("button", { name: "Set price" }).elements()).toEqual([]);
  });

  it("shows an accessible warning badge for mixed and fully unpriced models and supports keyboard actions", async () => {
    const onSetPrice = vi.fn();
    const onClose = vi.fn();

    await using mixedScreen = await render(
      <UsageModelDialog
        model={makeModel({
          model: "swe-2-high",
          provider: "devin",
          costUsd: 1.5,
          records: 2,
          unpricedRecords: 1,
          unpricedTokens: 400_000,
        })}
        environments={[]}
        metric="cost"
        chartWindow={EMPTY_WINDOW}
        onSetPrice={onSetPrice}
        onClose={onClose}
      />,
    );

    const mixedDialog = page.getByRole("dialog");
    await expect.element(mixedDialog.getByRole("definition").getByText("$1.50")).toBeVisible();
    await expect
      .element(mixedDialog.getByRole("status", { name: "400K tokens have no known price" }))
      .toBeVisible();

    const setPriceButton = mixedDialog.getByRole("button", { name: "Set price" });
    await expect.element(setPriceButton).toBeVisible();
    (setPriceButton.element() as HTMLElement).focus();
    await expect.element(setPriceButton).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    expect(onSetPrice).toHaveBeenCalledTimes(1);

    await userEvent.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(1);

    await mixedScreen[Symbol.asyncDispose]();

    await using _unpricedScreen = await render(
      <UsageModelDialog
        model={makeModel({
          model: "devin-default",
          provider: "devin",
          costUsd: 0,
          records: 2,
          unpricedRecords: 2,
          unpricedTokens: 1_000_000,
        })}
        environments={[]}
        metric="cost"
        chartWindow={EMPTY_WINDOW}
        onSetPrice={() => {}}
        onClose={() => {}}
      />,
    );

    const unpricedDialog = page.getByRole("dialog");
    await expect
      .element(unpricedDialog.getByRole("definition").getByText("Unpriced", { exact: true }))
      .toBeVisible();
    await expect
      .element(unpricedDialog.getByRole("status", { name: "1M tokens have no known price" }))
      .toBeVisible();
  });
});
