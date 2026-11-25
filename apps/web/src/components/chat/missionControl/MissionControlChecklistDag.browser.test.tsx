import {
  EnvironmentId,
  ThreadId,
  type OrchestrationV2ThreadScratchpadItem,
} from "@egresscode/contracts";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../../test/render";
import { MissionControlChecklistDag } from "./MissionControlChecklistDag";

const environmentId = EnvironmentId.make("env-mc-browser");

function makeHierarchicalChecklist(
  suffix: string,
): ReadonlyArray<OrchestrationV2ThreadScratchpadItem> {
  return [
    {
      id: "parent-task",
      text: `Parent task ${suffix}`,
      status: "in_progress",
    },
    {
      id: "child-task",
      parentId: "parent-task",
      text: `Child subtask ${suffix}`,
      status: "pending",
    },
  ];
}

it("transitions from empty null render to populated checklist without hook violations and resets collapsed state across threads", async () => {
  const threadOne = ThreadId.make("thread-mc-browser-1");
  const threadTwo = ThreadId.make("thread-mc-browser-2");

  await using screen = await render(
    <MissionControlChecklistDag
      environmentId={environmentId}
      threadId={threadOne}
      checklist={[]}
      receipts={[]}
    />,
    { router: false },
  );

  expect(screen.container.querySelector('[data-slot="mission-control-checklist-dag"]')).toBeNull();

  await screen.rerender(
    <MissionControlChecklistDag
      environmentId={environmentId}
      threadId={threadOne}
      checklist={makeHierarchicalChecklist("one")}
      receipts={[]}
    />,
  );

  await expect.element(page.getByText(/Child subtask one/)).toBeVisible();

  await page.getByRole("button", { name: "Collapse subtasks for Parent task one" }).click();
  await expect.element(page.getByText(/Child subtask one/)).not.toBeInTheDocument();

  await screen.rerender(
    <MissionControlChecklistDag
      environmentId={environmentId}
      threadId={threadTwo}
      checklist={makeHierarchicalChecklist("two")}
      receipts={[]}
    />,
  );

  await expect.element(page.getByText(/Child subtask two/)).toBeVisible();
});
