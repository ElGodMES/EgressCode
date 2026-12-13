import {
  EnvironmentId,
  ThreadId,
  type OrchestrationV2ThreadScratchpadItem,
} from "@egresscode/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { useUiStateStore } from "~/uiStateStore";
import { render } from "../../../../test/render";
import { MissionControlChecklistDag } from "./MissionControlChecklistDag";

function resetChecklistCompactState() {
  useUiStateStore.setState({ checklistCompact: true });
}

const { decide } = vi.hoisted(() => ({ decide: vi.fn() }));
vi.mock("~/state/orchestration", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    orchestrationEnvironment: {
      decideChecklistCapExtension: {
        permissionAtom: (id: EnvironmentId) => Atom.make(id !== "read-only"),
      },
      threadScratchpad: () => Atom.make(null),
    },
  };
});
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => decide }));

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
  resetChecklistCompactState();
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

it("shows the exact requested amounts and submits the displayed decision once", async () => {
  const threadId = ThreadId.make("team-cap");
  const request = {
    requestId: "cap-1",
    threadId,
    checklistItemId: "parser",
    originRevision: "r1",
    stateDigest: "test",
    grant: {
      recordedAt: "2026-11-25T12:00:00.000Z",
      reason: "Fix the remaining parser finding",
      reviewIncrement: 0,
      fixIncrement: 1,
    },
    allowance: {
      fixes: { used: 26, limit: 26, proposedLimit: 27 },
      extensions: { used: 8, limit: 8, proposedLimit: 9 },
      reviews: { used: 1, limit: 100, proposedLimit: 100 },
    },
    status: "pending" as const,
  };
  decide
    .mockReset()
    .mockResolvedValueOnce({ _tag: "Failure" })
    .mockResolvedValue({ _tag: "Success" });
  await using screen = await render(
    <MissionControlChecklistDag
      environmentId={environmentId}
      threadId={threadId}
      checklist={[
        { id: "parser", text: "Verify parser", status: "in_progress", capRequest: request },
      ]}
      receipts={[]}
    />,
  );
  await expect
    .element(screen.getByText("Verify parser (parser) · Awaiting approval"))
    .toBeVisible();
  await expect
    .element(screen.getByText("Additional reviews: 0. Additional fixes: 1."))
    .toBeVisible();
  await expect
    .element(screen.getByText("Fixes at request: 26/26 used. Proposed limit: 27."))
    .toBeVisible();
  await expect
    .element(screen.getByText("Extensions at request: 8/8 used. Proposed limit: 9."))
    .toBeVisible();
  await expect
    .element(screen.getByText("Reviews at request: 1/100 used. Proposed limit: 100."))
    .toBeVisible();
  await expect.element(screen.getByText(request.grant.reason)).toBeVisible();
  await screen.getByRole("button", { name: "Decline", exact: true }).click();
  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent("Failed to submit approval decision.");
  await screen.getByRole("button", { name: "Approve", exact: true }).click();
  await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
  expect(decide.mock.calls).toEqual([
    [
      {
        environmentId,
        input: { threadId, checklistItemId: "parser", requestId: "cap-1", decision: "decline" },
      },
    ],
    [
      {
        environmentId,
        input: { threadId, checklistItemId: "parser", requestId: "cap-1", decision: "approve" },
      },
    ],
  ]);
});

it.each([
  ["pending", "Awaiting approval", "read-only"],
  ["declined", "Declined", "operator"],
  ["approved", "Approved", "operator"],
  ["self_granted", "Approved", "operator"],
  ["stale", "Expired", "operator"],
] as const)(
  "shows a legacy %s request without decision controls for %s (%s)",
  async (status, label, environment) => {
    const threadId = ThreadId.make("team-cap");
    await using screen = await render(
      <MissionControlChecklistDag
        environmentId={EnvironmentId.make(environment)}
        threadId={threadId}
        checklist={[
          {
            id: "parser",
            text: "Verify parser",
            status: "pending",
            capRequest: {
              requestId: "legacy",
              threadId,
              checklistItemId: "parser",
              originRevision: "r1",
              stateDigest: "test",
              grant: {
                recordedAt: "2026-11-25T12:00:00.000Z",
                reviewIncrement: 1,
                fixIncrement: 0,
                reason: "Review the parser",
              },
              status,
            },
          },
        ]}
        receipts={[]}
      />,
    );
    const details = screen.getByRole("button", { name: "Details (1)", exact: true });
    const statusLine = screen.getByText(`Verify parser (parser) · ${label}`);
    if (status === "pending") {
      await expect.element(details).not.toBeInTheDocument();
    } else {
      await expect.element(details).toHaveAttribute("aria-expanded", "false");
      await expect.element(statusLine).not.toBeInTheDocument();
      await details.click();
    }
    await expect.element(statusLine).toBeVisible();
    await expect
      .element(screen.getByText("Additional reviews: 1. Additional fixes: 0."))
      .toBeVisible();
    await expect.element(screen.getByText(/Proposed limit:/)).not.toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: "Approve", exact: true }))
      .not.toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: "Decline", exact: true }))
      .not.toBeInTheDocument();
  },
);

it.each([220, 280])(
  "keeps extension history and row density independent at %dpx while decisions remain accessible",
  async (widthPx) => {
    resetChecklistCompactState();
    const container = document.createElement("div");
    container.style.width = `${widthPx}px`;
    container.style.overflow = "hidden";
    document.body.append(container);

    try {
      const threadOne = ThreadId.make(`thread-compact-1-${widthPx}`);
      const threadTwo = ThreadId.make(`thread-compact-2-${widthPx}`);
      const pending = {
        requestId: "cap-compact-1",
        checklistItemId: "item-1",
        originRevision: "r1",
        stateDigest: "test",
        grant: {
          recordedAt: "2026-11-25T12:00:00.000Z",
          reason: "Need one extra fix",
          reviewIncrement: 0,
          fixIncrement: 1,
        },
        status: "pending" as const,
      };
      const capItems = (threadId: ThreadId): ReadonlyArray<OrchestrationV2ThreadScratchpadItem> => [
        {
          id: "item-1",
          text: "Implement narrow collapsible checklist layout without horizontal overflow",
          status: "in_progress",
          owner: "Coder",
          acceptanceCriteria: "Zero horizontal overflow at 220px",
          capRequest: { ...pending, threadId },
        },
        ...(["approved", "declined", "approved"] as const).map((status, index) => ({
          id: `extension-${index}`,
          text: `Extension ${index}`,
          status: "completed" as const,
          capRequest: {
            ...pending,
            threadId,
            requestId: `cap-extension-${index}`,
            checklistItemId: `extension-${index}`,
            grant: { ...pending.grant, reason: `Extension reason ${index}` },
            status,
            ...(index === 2 ? { continuationPending: true as const } : {}),
          },
        })),
      ];

      await using screen = await render(
        <MissionControlChecklistDag
          environmentId={environmentId}
          threadId={threadOne}
          checklist={capItems(threadOne)}
          receipts={[]}
        />,
        { container, router: false },
      );

      const details = screen.getByRole("button", { name: "Details (2)", exact: true });
      const checklistToggle = screen.getByRole("button", { name: "Checklist", exact: true });
      const approved = screen.getByText("Extension 0 (extension-0) · Approved");
      const declined = screen.getByText("Extension 1 (extension-1) · Declined");
      const retry = screen.getByRole("button", { name: "Retry continuation", exact: true });
      await expect.element(details).toHaveAttribute("aria-expanded", "false");
      await expect.element(approved).not.toBeInTheDocument();
      await expect.element(declined).not.toBeInTheDocument();
      await expect.element(retry).toBeVisible();

      await details.click();
      await expect.element(details).toHaveAttribute("aria-expanded", "true");
      await expect.element(approved).toBeVisible();
      await expect.element(declined).toBeVisible();
      expect(
        approved.element().compareDocumentPosition(declined.element()) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(container.scrollWidth).toBeLessThanOrEqual(container.clientWidth);
      const heading = checklistToggle.getByText("Checklist", { exact: true }).element();
      expect(heading.scrollWidth).toBeLessThanOrEqual(heading.clientWidth);

      await userEvent.keyboard("{Enter}");
      await expect.element(details).toHaveAttribute("aria-expanded", "false");
      await expect.element(details).toHaveFocus();
      await userEvent.keyboard(" ");
      await expect.element(details).toHaveAttribute("aria-expanded", "true");

      // Default compact mode: single-line row, zero overflow.
      const row = container.querySelector('[data-checklist-item-id="item-1"]');
      expect(row?.getAttribute("data-item-expanded")).toBe("false");
      expect(container.scrollWidth).toBeLessThanOrEqual(container.clientWidth);
      expect((row as HTMLElement).scrollWidth).toBeLessThanOrEqual(
        (row as HTMLElement).clientWidth,
      );
      expect(container.textContent).not.toContain("Coder");

      // Clicking compact row expands details; collapse button collapses back.
      await screen
        .getByRole("button", {
          name: /Implement narrow collapsible checklist layout/,
        })
        .click();
      expect(row?.getAttribute("data-item-expanded")).toBe("true");
      await expect.element(screen.getByText("Coder", { exact: true })).toBeVisible();

      await screen
        .getByRole("button", {
          name: "Collapse details for Implement narrow collapsible checklist layout without horizontal overflow",
        })
        .click();
      expect(row?.getAttribute("data-item-expanded")).toBe("false");
      expect(container.textContent).not.toContain("Coder");

      await expect.element(details).toHaveAttribute("aria-expanded", "true");
      await screen
        .getByRole("button", { name: "Show full details for all checklist items" })
        .click();
      expect(useUiStateStore.getState().checklistCompact).toBe(false);
      expect(row?.getAttribute("data-item-expanded")).toBe("true");
      await expect
        .element(screen.getByRole("button", { name: "Show compact checklist rows" }))
        .toBeVisible();
      await expect.element(details).toHaveAttribute("aria-expanded", "true");

      // Collapsing Checklist header hides list while keeping pending ChecklistCapDecision visible.
      await checklistToggle.click();
      expect(container.querySelector("ul[aria-label='Thread checklist']")).toBeNull();
      await expect
        .element(screen.getByRole("button", { name: "Approve", exact: true }))
        .toBeVisible();

      await expect.element(details).not.toBeInTheDocument();
      await expect.element(approved).not.toBeInTheDocument();
      await expect.element(retry).toBeVisible();
      decide.mockReset().mockResolvedValue({ _tag: "Success" });
      await retry.click();
      expect(decide).toHaveBeenCalledExactlyOnceWith({
        environmentId,
        input: {
          threadId: threadOne,
          checklistItemId: "extension-2",
          requestId: "cap-extension-2",
          decision: "approve",
        },
      });
      await checklistToggle.click();
      await expect.element(details).toHaveAttribute("aria-expanded", "true");
      await checklistToggle.click();

      // Switching threads resets per-thread collapsed state while preserving persisted checklistCompact.
      await screen.rerender(
        <MissionControlChecklistDag
          environmentId={environmentId}
          threadId={threadTwo}
          checklist={[
            ...capItems(threadTwo),
            {
              id: "item-2",
              text: "Second thread task",
              status: "pending",
              owner: "Reviewer",
            },
          ]}
          receipts={[]}
        />,
      );

      expect(useUiStateStore.getState().checklistCompact).toBe(false);
      expect(container.querySelector("ul[aria-label='Thread checklist']")).not.toBeNull();
      await expect.element(details).toHaveAttribute("aria-expanded", "false");
      await expect.element(approved).not.toBeInTheDocument();
      const rowTwo = container.querySelector('[data-checklist-item-id="item-2"]');
      expect(rowTwo?.getAttribute("data-item-expanded")).toBe("true");
      await expect.element(screen.getByText("Reviewer", { exact: true })).toBeVisible();
    } finally {
      container.remove();
    }
  },
);
