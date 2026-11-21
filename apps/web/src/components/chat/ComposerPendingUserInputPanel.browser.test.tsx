import { EnvironmentId, RuntimeRequestId, ThreadId } from "@egresscode/contracts";
import type { ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import type { PendingUserInput } from "../../session-logic";
import { Select, SelectTrigger } from "../ui/select";
import { ComposerPendingUserInputPanel } from "./ComposerPendingUserInputPanel";

const threadRef = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };

const prompt: PendingUserInput = {
  requestId: RuntimeRequestId.make("question-shortcuts"),
  createdAt: "2026-10-31T00:00:00.000Z",
  dismissible: false,
  responseCapability: "live",
  questions: [
    {
      id: "question",
      header: "Rollout",
      question: "How should this ship?",
      options: [{ label: "Incremental", description: "One module at a time" }],
      multiSelect: true,
    },
  ],
};

it.each<{ focus: string; control: ReactNode; toggles: boolean }>([
  { focus: "a page button", control: <button type="button" aria-label="Focused" />, toggles: true },
  {
    focus: "a dialog",
    control: (
      <div role="dialog">
        <button type="button" aria-label="Focused" />
      </div>
    ),
    toggles: false,
  },
  {
    focus: "a popup",
    control: (
      <div data-slot="menu-popup">
        <button type="button" aria-label="Focused" />
      </div>
    ),
    toggles: false,
  },
  {
    focus: "a menu",
    control: (
      <div role="menu">
        <button type="button" role="menuitem" aria-label="Focused" />
      </div>
    ),
    toggles: false,
  },
  {
    focus: "a select",
    control: (
      <select aria-label="Focused">
        <option>One</option>
      </select>
    ),
    toggles: false,
  },
  {
    focus: "a closed select menu",
    control: (
      <Select>
        <SelectTrigger aria-label="Focused" />
      </Select>
    ),
    toggles: false,
  },
  {
    focus: "a device screen that takes the key",
    control: (
      <div
        role="application"
        aria-label="Focused"
        tabIndex={0}
        onKeyDown={(event) => event.preventDefault()}
      />
    ),
    toggles: false,
  },
])(
  "digit shortcut with focus in $focus toggles an option: $toggles",
  async ({ control, toggles }) => {
    const onToggleOption = vi.fn();
    await using screen = await render(
      <>
        {control}
        <ComposerPendingUserInputPanel
          pendingUserInputs={[prompt]}
          cwd={undefined}
          threadRef={threadRef}
          respondingRequestIds={[]}
          answers={{}}
          questionIndex={0}
          onToggleOption={onToggleOption}
          onAdvance={vi.fn()}
          onDismiss={vi.fn()}
        />
      </>,
    );
    await expect.element(screen.getByText("Incremental")).toBeVisible();
    screen.getByLabelText("Focused").element().focus();

    await userEvent.keyboard("1");

    expect(onToggleOption.mock.calls).toEqual(toggles ? [["question", "Incremental"]] : []);
  },
);

it("uses contiguous shortcuts and allows dismissal for alternates without a reset", async () => {
  const onToggleOption = vi.fn();
  const onDismiss = vi.fn();
  const usageLimit = {
    ...prompt,
    responseCapability: "message",
    responseMode: "message",
    dismissible: true,
    questions: [
      {
        id: "usage-limit",
        header: "Usage limit",
        question: "Sonnet hit its usage limit. Choose a model to continue:",
        multiSelect: false,
        options: [
          { label: "Haiku", description: "Role fallback", value: "0" },
          { label: "Luna", description: "Environment fallback", value: "1" },
        ],
      },
    ],
  } satisfies PendingUserInput;
  await using screen = await render(
    <ComposerPendingUserInputPanel
      pendingUserInputs={[usageLimit]}
      cwd={undefined}
      threadRef={threadRef}
      respondingRequestIds={[]}
      answers={{}}
      questionIndex={0}
      onToggleOption={onToggleOption}
      onAdvance={vi.fn()}
      onDismiss={onDismiss}
    />,
  );

  await expect.element(screen.getByText("Haiku", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Luna", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Wait for reset")).not.toBeInTheDocument();
  await userEvent.keyboard("3");
  expect(onToggleOption).not.toHaveBeenCalled();
  await userEvent.keyboard("1");
  await userEvent.keyboard("2");
  expect(onToggleOption.mock.calls).toEqual([
    ["usage-limit", "0"],
    ["usage-limit", "1"],
  ]);
  await screen.getByLabelText("Dismiss question without answering").click();
  expect(onDismiss).toHaveBeenCalledWith(usageLimit.requestId);
});
