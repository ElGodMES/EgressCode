import {
  EnvironmentId,
  ThreadId,
  type OrchestrationV2ThreadScratchpad,
} from "@egresscode/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import type { ComposerThreadTarget } from "~/composerDraftStore";
import "~/index.css";
import { render } from "../../../test/render";
import { ThreadDetailsScratchpadPanel } from "./ThreadDetailsScratchpadPanel";

const environmentId = EnvironmentId.make("environment");
const threadA = ThreadId.make("thread-a");
const threadB = ThreadId.make("thread-b");

function scratchpadFor(
  threadId: ThreadId,
  checklist: OrchestrationV2ThreadScratchpad["checklist"],
): OrchestrationV2ThreadScratchpad {
  return {
    teamThreadId: threadId,
    exists: checklist.length > 0,
    notes: "",
    checklist,
  };
}

const state = vi.hoisted(() => {
  const longTask =
    `C:\\Github\\eccode\\apps\\web\\src\\components\\chat\\ThreadDetailsScratchpadPanel.tsx — ` +
    "x".repeat(280);
  return {
    olderCursor: null as string | null,
    threadId: "thread-a",
    longTask,
    data: {
      teamThreadId: "thread-a" as ThreadId,
      exists: true,
      notes: "",
      checklist: [
        { id: "p", text: "Pending owned task", status: "pending", owner: "Planner" },
        { id: "i", text: "In-progress owned task", status: "in_progress", owner: "Coder" },
        { id: "c", text: "Completed owned task", status: "completed", owner: "Reviewer" },
        { id: "l", text: longTask, status: "in_progress", owner: "WindowsPath" },
      ],
    } as OrchestrationV2ThreadScratchpad | null,
    error: null as string | null,
    isPending: false,
    refresh: vi.fn(),
    projectFileReads: 0,
  };
});

vi.mock(import("~/components/files/projectFilesQueryState"), () => ({
  useProjectFileQuery: () => {
    state.projectFileReads += 1;
    throw new Error("ThreadDetailsScratchpadPanel must not read scratchpad.md");
  },
}));

vi.mock(import("~/state/entities"), async (importOriginal) => ({
  ...(await importOriginal()),
  useQuietThreadShells: () => [],
}));

vi.mock(import("~/state/orchestration"), async (importOriginal) => {
  const original = await importOriginal();
  return {
    ...original,
    orchestrationEnvironment: {
      ...original.orchestrationEnvironment,
      threadScratchpad: (
        args: Parameters<typeof original.orchestrationEnvironment.threadScratchpad>[0],
      ) => {
        if (args.input.cursor) state.olderCursor = args.input.cursor;
        return original.orchestrationEnvironment.threadScratchpad(args);
      },
    },
  };
});

vi.mock(import("~/state/query"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentQuery: (() => ({
    data: state.data,
    dataUpdatedAt: 0,
    error: state.error,
    failure: null,
    isPending: state.isPending,
    isSuccess: state.data !== null && state.error === null,
    refresh: state.refresh,
  })) as never,
}));

function narrowContainer() {
  const container = document.createElement("div");
  container.style.width = "220px";
  container.style.overflow = "hidden";
  document.body.append(container);
  return {
    container,
    [Symbol.dispose]: () => container.remove(),
  };
}

it("loads thread scratchpad via RPC with owners, wrapping, and thread switches", async () => {
  using mount = narrowContainer();
  state.threadId = "thread-a";
  state.data = scratchpadFor(threadA, [
    { id: "p", text: "Pending owned task", status: "pending", owner: "Planner" },
    { id: "i", text: "In-progress owned task", status: "in_progress", owner: "Coder" },
    { id: "c", text: "Completed owned task", status: "completed", owner: "Reviewer" },
    { id: "l", text: state.longTask, status: "in_progress", owner: "WindowsPath" },
  ]);
  state.isPending = false;
  state.error = null;
  state.projectFileReads = 0;
  state.refresh.mockClear();
  state.olderCursor = null;
  state.data = {
    ...state.data,
    notes: "Newest note",
    truncated: true,
    totalBytes: 256,
    nextCursor: "older",
  };

  const composerDraftTarget: ComposerThreadTarget = {
    environmentId,
    threadId: ThreadId.make(state.threadId),
  };

  await using screen = await render(
    <ThreadDetailsScratchpadPanel
      environmentId={environmentId}
      threadId={ThreadId.make(state.threadId)}
      workspaceMutationId={null}
      composerDraftTarget={composerDraftTarget}
    />,
    { container: mount.container },
  );

  await expect.element(page.getByText("Planner", { exact: true })).toBeVisible();
  await expect.element(page.getByText("Coder", { exact: true })).toBeVisible();
  await expect.element(page.getByText("WindowsPath", { exact: true })).toBeVisible();
  await expect.element(page.getByText("Reviewer", { exact: true })).toBeVisible();
  const rows = mount.container.querySelectorAll("ul[aria-label='Thread checklist'] > li");
  expect(rows.length).toBe(4);
  expect(rows[0]?.textContent).toContain("Planner");
  expect(rows[0]?.textContent).toContain("Pending owned task");
  expect(rows[1]?.textContent).toContain("Coder");
  expect(rows[1]?.textContent).toContain("In-progress owned task");
  expect(rows[2]?.textContent).toContain("Reviewer");
  expect(rows[2]?.textContent).toContain("Completed owned task");
  expect(rows[3]?.textContent).toContain("WindowsPath");
  expect(rows[3]?.textContent).toContain(state.longTask);

  const longText = rows[3]?.querySelector("span.break-all");
  expect(longText?.className).toContain("break-all");
  expect(longText?.className).not.toMatch(/truncate|line-clamp|ellipsis/);

  await page.getByRole("button", { name: "Scratchpad Show" }).click();
  await expect.element(page.getByText("Newest note")).toBeVisible();
  await expect.element(page.getByText("Older notes are available. 256 bytes total.")).toBeVisible();
  state.data = {
    ...state.data,
    notes: "Previous note",
    truncated: false,
    nextCursor: null,
  };
  await page.getByRole("button", { name: "Load older notes" }).click();
  expect(state.olderCursor).toBe("older");
  await expect.element(page.getByText("Previous note")).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Show latest notes" })).toBeVisible();

  state.threadId = "thread-b";
  state.isPending = true;
  state.data = null;
  await screen.rerender(
    <ThreadDetailsScratchpadPanel
      environmentId={environmentId}
      threadId={ThreadId.make(state.threadId)}
      workspaceMutationId={null}
      composerDraftTarget={{
        environmentId,
        threadId: ThreadId.make(state.threadId),
      }}
    />,
  );
  await expect.element(page.getByText("Loading checklist…", { exact: true })).toBeVisible();
  expect(mount.container.textContent).not.toContain("Pending owned task");

  state.isPending = false;
  state.data = scratchpadFor(threadB, [
    { id: "b", text: "Beta thread only row", status: "pending", owner: "Inspector" },
  ]);
  await screen.rerender(
    <ThreadDetailsScratchpadPanel
      environmentId={environmentId}
      threadId={ThreadId.make(state.threadId)}
      workspaceMutationId={null}
      composerDraftTarget={{
        environmentId,
        threadId: ThreadId.make(state.threadId),
      }}
    />,
  );

  expect(mount.container.textContent).toContain("Beta thread only row");
  expect(mount.container.textContent).not.toContain(state.longTask);
  expect(state.projectFileReads).toBe(0);
  expect(state.refresh).toHaveBeenCalledTimes(2);
  expect(mount.container.textContent).not.toContain("Previous note");
});

it("keeps typed metadata visible and within the scratchpad panel", async () => {
  using mount = narrowContainer();
  const longFile = "src/" + "long-path".repeat(20) + ".ts";
  state.data = scratchpadFor(threadA, [
    {
      id: "typed",
      text: "Implement",
      status: "pending",
      root: "/worktree",
      files: [longFile, "src/index.ts"],
      dependsOn: ["prepare", "review"],
      verifyCmd: "vp test run src/index.test.ts",
      acceptanceCriteria: "Tests pass",
      baseSha: "refs/heads/main",
    },
    { id: "legacy", text: "Legacy", status: "completed" },
  ]);
  state.error = null;
  state.isPending = false;
  await using screen = await render(
    <ThreadDetailsScratchpadPanel
      environmentId={environmentId}
      threadId={threadA}
      workspaceMutationId={null}
      composerDraftTarget={{ environmentId, threadId: threadA }}
    />,
    { container: mount.container },
  );
  const checklist = screen.getByRole("list", { name: "Thread checklist" });
  for (const text of [
    "root=/worktree",
    "files=" + longFile + ", src/index.ts",
    "dependsOn=prepare, review",
    "verifyCmd=vp test run src/index.test.ts",
    "acceptanceCriteria=Tests pass",
    "baseSha=refs/heads/main",
  ]) {
    await expect.element(checklist.getByText(text, { exact: true })).toBeVisible();
  }
  const [typed, legacy] = mount.container.querySelectorAll("li");
  expect(typed?.scrollWidth).toBe(typed?.clientWidth);
  expect(legacy?.querySelector("code")).toBeNull();
});
