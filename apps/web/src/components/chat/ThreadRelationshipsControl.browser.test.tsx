import "~/index.css";
import * as DateTime from "effect/DateTime";
import { EnvironmentId, NodeId, ThreadId } from "@egresscode/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

const state = vi.hoisted(() => ({
  projection: null as unknown,
  commandSucceeds: false,
  relatedShells: [] as unknown[],
  environmentThreads: [] as unknown[],
  hiddenKeys: new Set<string>(),
  threadTitles: {} as Record<string, string>,
  archivedThreads: [] as unknown[],
}));

vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((atom: unknown) =>
    atom === null
      ? { data: null, isSuccess: false, isPending: false }
      : { data: state.threadTitles, isSuccess: true, isPending: false }) as never,
}));

const environmentThreadsAtomSentinel = vi.hoisted(() => ({ mock: "environmentThreadsAtom" }));

vi.mock(import("../../state/threads"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentThreadShells: {
      ...actual.environmentThreadShells,
      environmentThreadsAtom: (() => environmentThreadsAtomSentinel) as never,
    },
  };
});

vi.mock(import("@effect/atom-react"), async (original) => ({
  ...(await original()),
  useAtomValue: ((atom: unknown) =>
    atom === environmentThreadsAtomSentinel ? state.environmentThreads : false) as never,
}));

vi.mock(import("../../state/entities"), () => ({
  useQuietThreadShell: (() => null) as never,
  useQuietThreadProjection: ((ref: unknown) =>
    ref === null ? null : { projection: state.projection }) as never,
  useThreadRelationshipShells: (() =>
    state.projection === null
      ? []
      : [(state.projection as { thread: unknown }).thread, ...state.relatedShells]) as never,
  useProjects: (() => []) as never,
  useHiddenThreadKeys: (() => state.hiddenKeys) as never,
  useAnyEnvironmentHiding: (() => state.hiddenKeys.size > 0) as never,
}));
vi.mock(import("../../state/environments"), () => ({
  useEnvironment: (() => null) as never,
  useEnvironmentProviders: (() => new Map()) as never,
}));
vi.mock(import("../../lib/archivedThreadsState"), () => ({
  useArchivedThreadSnapshots: (() => ({
    snapshots: [{ environmentId: "environment", snapshot: { threads: state.archivedThreads } }],
  })) as never,
}));
vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: (() => async () =>
    state.commandSucceeds
      ? AsyncResult.success(undefined)
      : AsyncResult.failure(Cause.fail(new Error("Connection lost")))) as never,
}));

import { threadKey } from "@egresscode/client-runtime/state/entities";
import { render } from "../../../test/render";
import { makeThreadProjectionFixture } from "../../test-fixtures";
import { ScrollArea } from "../ui/scroll-area";
import { ToastProvider } from "../ui/toast";
import { ThreadRelationshipsPanel } from "./ThreadRelationshipsControl";

const environmentId = EnvironmentId.make("environment");
const threadId = ThreadId.make("fork");

function setup() {
  state.commandSucceeds = false;
  state.relatedShells = [];
  state.environmentThreads = [];
  state.hiddenKeys = new Set();
  state.threadTitles = { source: "Source" };
  state.archivedThreads = [];
  state.projection = {
    thread: {
      id: threadId,
      title: "Fork",
      activeProviderThreadId: null,
      lineage: { parentThreadId: ThreadId.make("source"), relationshipToParent: "fork" },
      forkedFrom: null,
    },
    runs: [{ id: "run", ordinal: 1, status: "completed" }],
    subagents: [],
    contextTransfers: [],
    providerThreads: [],
    providerSessions: [{ id: "session", status: "ready" }],
  };
}

it.each([
  ["merge", "Could not merge back"],
  ["disconnect", "Could not disconnect agent session"],
])("reports a rejected %s command and clears the busy state", async (action, title) => {
  setup();
  await using screen = await render(
    <ToastProvider timeout={0}>
      <ThreadRelationshipsPanel
        environmentId={environmentId}
        threadId={threadId}
        showLineage
        showSideChats
      />
    </ToastProvider>,
  );

  if (action === "merge") {
    await screen.getByRole("button", { name: "Merge back to source conversation" }).click();
  } else {
    await screen.getByRole("button", { name: "More thread actions" }).click();
    await page.getByRole("menuitem", { name: "Disconnect agent session" }).click();
  }

  await expect.element(page.getByText(title, { exact: true })).toBeVisible();
  await expect
    .element(
      screen.getByRole("button", {
        name: action === "merge" ? "Merge back to source conversation" : "More thread actions",
      }),
    )
    .toBeEnabled();
});

it.each([
  ["merge", "Could not merge back"],
  ["disconnect", "Could not disconnect agent session"],
])("clears the previous %s error after a successful retry", async (action, title) => {
  setup();
  await using screen = await render(
    <ToastProvider timeout={0}>
      <ThreadRelationshipsPanel
        environmentId={environmentId}
        threadId={threadId}
        showLineage
        showSideChats
      />
    </ToastProvider>,
    { router: "/environment/fork" },
  );

  const runAction = async () => {
    if (action === "merge") {
      await screen.getByRole("button", { name: "Merge back to source conversation" }).click();
    } else {
      await screen.getByRole("button", { name: "More thread actions" }).click();
      await page.getByRole("menuitem", { name: "Disconnect agent session" }).click();
    }
  };

  await runAction();
  await expect.element(page.getByText(title, { exact: true })).toBeVisible();
  expect(screen.router?.state.location.pathname).toBe("/environment/fork");

  state.commandSucceeds = true;
  await runAction();

  await expect.element(page.getByText(title, { exact: true })).not.toBeInTheDocument();
  await vi.waitFor(() => {
    expect(screen.router?.state.location.pathname).toBe(
      action === "merge" ? "/environment/source" : "/environment/fork",
    );
  });
  if (action === "disconnect") {
    await expect.element(screen.getByRole("button", { name: "More thread actions" })).toBeEnabled();
  }
});

it("opens an idle child from Lineage when its shell has not been loaded", async () => {
  setup();
  const projection = makeThreadProjectionFixture();
  const childId = ThreadId.make("omitted-child");
  const environmentId = EnvironmentId.make("local");
  state.projection = {
    ...projection,
    subagents: [
      {
        id: NodeId.make("agent"),
        threadId: projection.thread.id,
        runId: null,
        parentNodeId: NodeId.make("parent"),
        origin: "app_owned",
        createdBy: "agent",
        driver: "codex",
        providerInstanceId: projection.thread.providerInstanceId,
        providerThreadId: null,
        childThreadId: childId,
        nativeTaskRef: null,
        prompt: "Inspect the change",
        title: "Idle child",
        model: null,
        status: "completed",
        result: null,
        startedAt: null,
        completedAt: projection.thread.updatedAt,
        updatedAt: projection.thread.updatedAt,
      },
    ],
  };
  await using screen = await render(
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={projection.thread.id}
      showLineage
      showSideChats
    />,
  );
  await screen.getByRole("button", { name: /Previous agents/ }).click();
  const child = screen.getByRole("button", { name: /Idle child/ });
  await expect.element(child).toBeEnabled();
  await child.click();
  await vi.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe("/local/omitted-child"),
  );
});

it("shows a lineage thread's full title in its tooltip", async () => {
  setup();
  const longTitle = "Compare the lineage tooltip against a title that the row truncates";
  const sourceThread = {
    ...(state.projection as { thread: Record<string, unknown> }).thread,
    id: "source",
    title: longTitle,
    lineage: { parentThreadId: null, relationshipToParent: null },
  };
  state.relatedShells = [sourceThread];
  await using _screen = await render(
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={threadId}
      showLineage
      showSideChats={false}
    />,
  );

  await userEvent.hover(page.getByText(longTitle, { exact: true }));
  await vi.waitFor(() =>
    expect(document.querySelector('[data-slot="tooltip-popup"]')?.textContent).toContain(longTitle),
  );
});

it("shows a side chat's full title in its tooltip", async () => {
  setup();
  const longTitle = "Side chat question with a title that the side chat row truncates";
  state.relatedShells = [
    {
      id: "side",
      title: longTitle,
      lineage: {
        parentThreadId: threadId,
        relationshipToParent: "fork",
        rootThreadId: threadId,
        sideChat: true,
      },
    },
  ];
  await using _screen = await render(
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={threadId}
      showLineage={false}
      showSideChats
    />,
  );

  await userEvent.hover(page.getByText(longTitle, { exact: true }));
  await vi.waitFor(() =>
    expect(document.querySelector('[data-slot="tooltip-popup"]')?.textContent).toContain(longTitle),
  );
});

it("shows a remote subagent's full title in its tooltip even when its environment is unavailable", async () => {
  setup();
  const longTitle = "Investigate a remote subagent issue across linked environments";
  const remoteEnvId = EnvironmentId.make("remote-env");
  const remoteThreadId = ThreadId.make("remote-thread");
  const now = DateTime.makeUnsafe("2026-10-31T20:00:00.000Z");
  state.projection = {
    ...(state.projection as Record<string, unknown>),
    subagents: [
      {
        id: NodeId.make("remote-agent"),
        threadId,
        runId: null,
        parentNodeId: NodeId.make("parent"),
        origin: "app_owned",
        createdBy: "agent",
        driver: "codex",
        providerInstanceId: "provider",
        providerThreadId: null,
        childThreadId: null,
        nativeTaskRef: null,
        prompt: "Run remote task",
        title: longTitle,
        model: null,
        status: "completed",
        result: null,
        startedAt: null,
        completedAt: null,
        updatedAt: now,
        remoteChild: {
          environmentId: remoteEnvId,
          threadId: remoteThreadId,
          label: "Remote VM with a long machine name in the office",
        },
      },
    ],
  };
  await using screen = await render(
    <div style={{ width: 320 }}>
      <ThreadRelationshipsPanel
        environmentId={environmentId}
        threadId={threadId}
        showLineage
        showSideChats={false}
      />
    </div>,
    { router: "/environment/fork" },
  );

  // A finished remote task sits with the other finished agents, not in its own list.
  await expect
    .element(screen.getByRole("button", { name: new RegExp(longTitle) }))
    .not.toBeInTheDocument();
  await screen.getByRole("button", { name: /Previous agents/ }).click();
  const row = screen.getByRole("button", { name: new RegExp(longTitle) });
  // A long environment label must not squeeze the title out of the row.
  expect(
    page.getByText(longTitle, { exact: true }).element().getBoundingClientRect().width,
  ).toBeGreaterThan(0);
  await userEvent.hover(row);
  await vi.waitFor(() =>
    expect(document.querySelector('[data-slot="tooltip-popup"]')?.textContent).toContain(longTitle),
  );
  expect(document.querySelector('[data-slot="tooltip-popup"]')?.textContent).toContain(
    "Runs on Remote VM with a long machine name in the office. Connect to it to open the thread there.",
  );

  await row.click({ force: true });
  expect(screen.router?.state.location.pathname).toBe("/environment/fork");
});

it("explains why Merge back is unavailable before the fork completes a run", async () => {
  setup();
  state.projection = { ...(state.projection as Record<string, unknown>), runs: [] };
  await using screen = await render(
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={threadId}
      showLineage
      showSideChats={false}
    />,
    { router: "/environment/fork" },
  );

  const mergeBack = screen.getByRole("button", { name: "Merge back to source conversation" });
  await userEvent.hover(mergeBack);
  await vi.waitFor(() =>
    expect(document.querySelector('[data-slot="tooltip-popup"]')?.textContent).toBe(
      "Complete a run in this fork before merging it back",
    ),
  );

  state.commandSucceeds = true;
  await mergeBack.click({ force: true });
  expect(screen.router?.state.location.pathname).toBe("/environment/fork");
});

it("shows a delegated-from thread's full title in its tooltip even when its environment is unavailable", async () => {
  setup();
  const longTitle = "Parent task delegated from another machine that has a long description";
  state.projection = {
    ...(state.projection as Record<string, unknown>),
    thread: {
      ...(state.projection as { thread: Record<string, unknown> }).thread,
      delegatedFrom: {
        environmentId: EnvironmentId.make("parent-env"),
        threadId: ThreadId.make("parent-thread"),
        title: longTitle,
      },
    },
  };
  await using screen = await render(
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={threadId}
      showLineage
      showSideChats={false}
    />,
    { router: "/environment/fork" },
  );

  const row = screen.getByRole("button", { name: new RegExp(longTitle) });
  await userEvent.hover(row);
  await vi.waitFor(() =>
    expect(document.querySelector('[data-slot="tooltip-popup"]')?.textContent).toContain(longTitle),
  );
  expect(document.querySelector('[data-slot="tooltip-popup"]')?.textContent).toContain(
    "Delegated from a linked environment. Connect to it to open the parent thread.",
  );

  await row.click({ force: true });
  expect(screen.router?.state.location.pathname).toBe("/environment/fork");
});

it("hides a deleted fork and keeps unloaded and archived forks with their current titles", async () => {
  setup();
  const projection = makeThreadProjectionFixture();
  state.threadTitles = { "unloaded-fork": "Unloaded fork", "archived-fork": "Archived fork" };
  state.archivedThreads = [
    {
      ...projection.thread,
      id: ThreadId.make("archived-fork"),
      title: "Old archived title",
      archivedAt: projection.thread.updatedAt,
      lineage: { parentThreadId: projection.thread.id, relationshipToParent: "fork" },
    },
  ];
  state.projection = {
    ...projection,
    contextTransfers: ["deleted-fork", "unloaded-fork", "archived-fork"].map((id) => ({
      sourceThreadId: projection.thread.id,
      targetThreadId: ThreadId.make(id),
      status: "pending",
    })),
  };
  await using screen = await render(
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={projection.thread.id}
      showLineage
      showSideChats
    />,
  );
  await expect.element(screen.getByText("Unloaded fork", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Archived fork", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("deleted-fork", { exact: true })).not.toBeInTheDocument();
});

it.each([1, 18])("continues scrolling the panel past a list of %i subagents", async (count) => {
  setup();
  const projection = makeThreadProjectionFixture();
  state.projection = projection;
  state.relatedShells = Array.from({ length: count }, (_, index) => ({
    id: ThreadId.make(`subagent-${index}`),
    title: `Subagent ${index}`,
    forkedFrom: null,
    lineage: { parentThreadId: projection.thread.id, relationshipToParent: "subagent" },
    activityRunStatus: "running",
    status: "running",
  }));
  await using screen = await render(
    <div data-testid="panel" style={{ height: 320, width: 280 }}>
      <ScrollArea>
        <ThreadRelationshipsPanel
          environmentId={environmentId}
          threadId={projection.thread.id}
          showLineage
          showSideChats
        />
        <div style={{ height: 600 }} />
      </ScrollArea>
    </div>,
  );
  if (count > 6) {
    await screen.getByRole("button", { name: "Show 12 more" }).click();
    await expect.element(screen.getByText("Subagent 17", { exact: true })).toBeInTheDocument();
  }
  const list = screen.getByRole("list", { name: "Related threads" }).element();
  const viewport = screen
    .getByTestId("panel")
    .element()
    .querySelector<HTMLElement>("[data-slot=scroll-area-viewport]")!;
  list.scrollTop = list.scrollHeight;
  if (count > 6) expect(list.scrollTop).toBeGreaterThan(0);
  viewport.scrollTop = 0;
  await userEvent.wheel(list, { delta: { y: 300 } });
  await vi.waitFor(() => expect(viewport.scrollTop).toBeGreaterThan(0));
});

it("expands nested subagents, shows real status totals and execution details, and opens a grandchild", async () => {
  setup();
  const projection = makeThreadProjectionFixture();
  const childId = ThreadId.make("child-agent");
  const grandRunningId = ThreadId.make("grand-running");
  const grandFailedId = ThreadId.make("grand-failed");
  state.projection = { ...projection, subagents: [] };
  state.relatedShells = [
    {
      id: childId,
      title: "Coordinator agent",
      forkedFrom: null,
      lineage: { parentThreadId: projection.thread.id, relationshipToParent: "subagent" },
      activityRunStatus: null,
      status: "completed",
      archivedAt: null,
      createdAt: DateTime.makeUnsafe("2026-06-02T00:00:00.000Z"),
    },
  ];
  state.environmentThreads = [
    ...state.relatedShells,
    {
      id: grandRunningId,
      title: "Leaf runner",
      forkedFrom: null,
      lineage: { parentThreadId: childId, relationshipToParent: "subagent" },
      activityRunStatus: "running",
      status: "running",
      archivedAt: null,
      blockedOnThreadWait: true,
      pendingBackgroundTasks: [{ id: "bg-1" }],
      createdAt: DateTime.makeUnsafe("2026-06-03T00:00:00.000Z"),
    },
    {
      id: grandFailedId,
      title: "Leaf checker",
      forkedFrom: null,
      lineage: { parentThreadId: childId, relationshipToParent: "subagent" },
      activityRunStatus: null,
      status: "failed",
      lastError: "Assertion failed",
      archivedAt: null,
      createdAt: DateTime.makeUnsafe("2026-06-02T00:00:00.000Z"),
    },
  ];

  await using screen = await render(
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={projection.thread.id}
      showLineage
      showSideChats={false}
    />,
    { router: `/${environmentId}/${projection.thread.id}` },
  );

  // Finished direct subagent stays active because its grandchild is still running.
  await expect.element(screen.getByText("Lineage · 1 running", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("1 working · 1 failed", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Leaf runner", { exact: true })).not.toBeInTheDocument();

  await screen.getByRole("button", { name: "Expand Coordinator agent subagents" }).click();
  await expect.element(screen.getByText("Leaf runner", { exact: true })).toBeVisible();
  await expect
    .element(screen.getByText("Waiting on subagent · 1 background task", { exact: true }))
    .toBeVisible();
  await expect.element(screen.getByText("Assertion failed", { exact: true })).toBeVisible();

  await screen.getByRole("button", { name: /Leaf runner/ }).click();
  await vi.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe(`/${environmentId}/${grandRunningId}`),
  );
});

it.each(["workflow", "root"] as const)(
  "keeps exclusive descendants of workflow members reachable under the member when parented to %s without duplicating members or revealing hidden subtrees",
  async (memberParentKind) => {
    setup();
    const projection = makeThreadProjectionFixture();
    const workflowThreadId = ThreadId.make("workflow-thread");
    const memberId = ThreadId.make("member-thread");
    const descendantId = ThreadId.make("member-descendant");
    const hiddenMemberId = ThreadId.make("hidden-member");
    const hiddenDescendantId = ThreadId.make("hidden-descendant");
    const memberParentId =
      memberParentKind === "workflow" ? workflowThreadId : projection.thread.id;

    state.projection = {
      ...projection,
      subagents: [
        {
          id: NodeId.make("workflow-node"),
          title: "Build workflow",
          prompt: "",
          model: null,
          status: "completed",
          result: null,
          childThreadId: workflowThreadId,
          origin: "provider_native",
          driver: "claudeAgent",
          providerInstanceId: "claude",
          modelSelection: null,
          startedAt: DateTime.makeUnsafe("2026-08-01T10:00:00.000Z"),
          completedAt: DateTime.makeUnsafe("2026-08-01T10:05:00.000Z"),
          updatedAt: DateTime.makeUnsafe("2026-08-01T10:05:00.000Z"),
          workflow: {
            phases: [{ index: 0, title: "Run" }],
            agents: [
              {
                index: 1,
                phaseIndex: 0,
                label: "Member agent",
                state: "completed",
                childThreadId: memberId,
              },
              {
                index: 2,
                phaseIndex: 0,
                label: "Hidden member",
                state: "completed",
                childThreadId: hiddenMemberId,
              },
            ],
          },
        },
      ],
    };
    state.hiddenKeys = new Set([threadKey({ environmentId, threadId: hiddenMemberId })]);
    state.relatedShells = [
      {
        id: workflowThreadId,
        title: "Build workflow",
        forkedFrom: null,
        lineage: { parentThreadId: projection.thread.id, relationshipToParent: "subagent" },
        activityRunStatus: null,
        status: "completed",
        archivedAt: null,
        createdAt: DateTime.makeUnsafe("2026-08-01T10:00:00.000Z"),
      },
    ];
    state.environmentThreads = [
      ...state.relatedShells,
      {
        id: memberId,
        title: "Member agent",
        forkedFrom: null,
        lineage: { parentThreadId: memberParentId, relationshipToParent: "subagent" },
        activityRunStatus: null,
        status: "completed",
        archivedAt: null,
        createdAt: DateTime.makeUnsafe("2026-08-01T10:01:00.000Z"),
      },
      {
        id: descendantId,
        title: "Member descendant",
        forkedFrom: null,
        lineage: { parentThreadId: memberId, relationshipToParent: "subagent" },
        activityRunStatus: "running",
        status: "running",
        archivedAt: null,
        createdAt: DateTime.makeUnsafe("2026-08-01T10:02:00.000Z"),
      },
      {
        id: hiddenMemberId,
        title: "Hidden member",
        forkedFrom: null,
        lineage: { parentThreadId: memberParentId, relationshipToParent: "subagent" },
        activityRunStatus: null,
        status: "completed",
        archivedAt: null,
        createdAt: DateTime.makeUnsafe("2026-08-01T10:01:30.000Z"),
      },
      {
        id: hiddenDescendantId,
        title: "Hidden descendant",
        forkedFrom: null,
        lineage: { parentThreadId: hiddenMemberId, relationshipToParent: "subagent" },
        activityRunStatus: "running",
        status: "running",
        archivedAt: null,
        createdAt: DateTime.makeUnsafe("2026-08-01T10:02:30.000Z"),
      },
    ];

    await using screen = await render(
      <ThreadRelationshipsPanel
        environmentId={environmentId}
        threadId={projection.thread.id}
        showLineage
        showSideChats={false}
      />,
      { router: `/${environmentId}/${projection.thread.id}` },
    );

    // Only the visible member's exclusive descendant is counted; the hidden member's subtree is excluded.
    await expect.element(screen.getByText("Lineage · 1 running", { exact: true })).toBeVisible();
    // Workflow member must not be duplicated as a top-level lineage row before expanding the workflow.
    await expect.element(screen.getByText("Member agent", { exact: true })).not.toBeInTheDocument();

    await screen.getByRole("button", { name: "Expand Build workflow" }).click();
    await screen.getByRole("button", { name: "Expand Run phase, done" }).click();

    await expect.element(screen.getByText("Member agent", { exact: true })).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Expand Hidden member subagents" }))
      .not.toBeInTheDocument();
    await expect
      .element(screen.getByText("Hidden descendant", { exact: true }))
      .not.toBeInTheDocument();

    await screen.getByRole("button", { name: "Expand Member agent subagents" }).click();
    await expect.element(screen.getByText("Member descendant", { exact: true })).toBeVisible();

    await screen.getByRole("button", { name: /Member descendant/ }).click();
    await vi.waitFor(() =>
      expect(screen.router?.state.location.pathname).toBe(`/${environmentId}/${descendantId}`),
    );
  },
);
