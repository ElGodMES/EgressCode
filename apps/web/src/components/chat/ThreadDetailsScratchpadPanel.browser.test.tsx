import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { GTProvider } from "gt-react";
import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type AssetResource,
  type ClientSettings,
  type CompletionReceiptSummary,
  type OrchestrationV2FileReservation,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadScratchpad,
} from "@egresscode/contracts";
import { formatSubagentDisplayTitle } from "@egresscode/client-runtime/state/subagent-display";
import type { EnvironmentThreadShell } from "@egresscode/client-runtime/state/shell";
import * as DateTime from "effect/DateTime";
import { Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import type { AssetUrlState } from "~/assets/assetUrls";
import type { ComposerThreadTarget } from "~/composerDraftStore";
import { selectThreadDiffPanelSelection, useDiffPanelStore } from "~/diffPanelStore";
import "~/index.css";
import { selectActiveRightPanel, useRightPanelStore } from "~/rightPanelStore";
import { makeThreadFixture } from "~/test-fixtures";
import { useUiStateStore } from "~/uiStateStore";
import { render } from "../../../test/render";
import { ThreadDetailsScratchpadPanel } from "./ThreadDetailsScratchpadPanel";

const environmentId = EnvironmentId.make("environment");
const threadA = ThreadId.make("thread-a");
const threadB = ThreadId.make("thread-b");
const childActiveId = ThreadId.make("child-active");
const childDoneId = ThreadId.make("child-done");
const FIXED_EXPIRES_AT = 1_800_000_000_000;

const PIXEL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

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

function makeChildShell(input: {
  readonly id: ThreadId;
  readonly title: string;
  readonly status: "running" | "completed";
}): EnvironmentThreadShell {
  const providerInstanceId = ProviderInstanceId.make("codex");
  const runId = RunId.make(`run-${input.id}`);
  return makeThreadFixture({
    environmentId,
    id: input.id,
    projectId: ProjectId.make("project-1"),
    title: input.title,
    lineage: {
      parentThreadId: threadA,
      relationshipToParent: "subagent",
      rootThreadId: threadA,
    },
    runtime: {
      status: input.status,
      activeRunId: input.status === "running" ? runId : null,
      activityStartedAt: input.status === "running" ? "2026-11-22T00:00:00.000Z" : null,
      providerInstanceId,
      providerName: "Codex",
      lastError: null,
      updatedAt: "2026-11-22T00:01:30.000Z",
    },
    latestRun: {
      runId,
      status: input.status,
      requestedAt: "2026-11-22T00:00:00.000Z",
      startedAt: "2026-11-22T00:00:00.000Z",
      completedAt: input.status === "completed" ? "2026-11-22T00:01:30.000Z" : null,
      assistantMessageId: null,
    },
  });
}

const state = vi.hoisted(() => {
  const longTask =
    `C:\\Github\\eccode\\apps\\web\\src\\components\\chat\\ThreadDetailsScratchpadPanel.tsx - ` +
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
    shells: [] as EnvironmentThreadShell[],
    projection: null as { readonly subagents: ReadonlyArray<OrchestrationV2Subagent> } | null,
    canOperateAtom: null as unknown as Atom.Writable<boolean>,
    releasePermissionAtom: null as unknown as Atom.Writable<boolean>,
    releaseCalls: [] as Array<{ threadId: ThreadId; reservationId: string }>,
    interruptCalls: [] as Array<{ threadId: ThreadId; subagentId?: NodeId }>,
    assetUrlResolver: null as ((resource: AssetResource | null) => AssetUrlState) | null,
    assetRefreshCalls: [] as Array<AssetResource | null>,
  };
});

vi.mock(import("~/components/files/projectFilesQueryState"), () => ({
  useProjectFileQuery: () => {
    state.projectFileReads += 1;
    throw new Error("ThreadDetailsScratchpadPanel must not read scratchpad.md");
  },
}));

vi.mock(import("~/hooks/useSettings"), async (importOriginal) => ({
  ...(await importOriginal()),
  useClientSettings: ((select: (settings: ClientSettings) => unknown) =>
    select({ ...DEFAULT_CLIENT_SETTINGS })) as never,
}));

vi.mock(import("~/state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentScope: () => useAtomValue(state.canOperateAtom),
}));

vi.mock(import("~/state/entities"), async (importOriginal) => ({
  ...(await importOriginal()),
  useQuietThreadShells: () => state.shells,
  useQuietThreadProjection: (() =>
    state.projection === null ? null : { projection: state.projection }) as never,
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
      releaseReservation: {
        kind: "releaseReservation" as const,
        label: "release-reservation",
        permissionAtom: () => state.releasePermissionAtom,
      } as never,
    },
  };
});

vi.mock(import("~/state/threads"), async (importOriginal) => {
  const original = await importOriginal();
  return {
    ...original,
    threadEnvironment: {
      ...original.threadEnvironment,
      interruptTurn: {
        kind: "interruptTurn" as const,
        label: "interrupt-turn",
      } as never,
    },
  };
});

vi.mock(import("~/state/use-atom-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomCommand: ((command: unknown) => async (payload: { input: unknown }) => {
    if (command && typeof command === "object" && "kind" in command) {
      if (command.kind === "releaseReservation") {
        state.releaseCalls.push(payload.input as { threadId: ThreadId; reservationId: string });
        return { _tag: "Success", value: { released: true, reservation: null } };
      }
      if (command.kind === "interruptTurn") {
        state.interruptCalls.push(payload.input as { threadId: ThreadId; subagentId?: NodeId });
        return { _tag: "Success", value: undefined };
      }
    }
    return { _tag: "Success", value: undefined };
  }) as never,
}));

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

vi.mock(import("~/assets/assetUrls"), async (importOriginal) => {
  const original = await importOriginal();
  return {
    ...original,
    useAssetUrlState: (_environmentId: EnvironmentId | null, resource: AssetResource | null) => {
      if (state.assetUrlResolver) {
        return state.assetUrlResolver(resource);
      }
      return { _tag: "Loading" } as AssetUrlState;
    },
    useAssetUrlRefresh:
      (_environmentId: EnvironmentId | null, resource: AssetResource | null) => async () => {
        state.assetRefreshCalls.push(resource);
        return null;
      },
  };
});

function sizedContainer(widthPx: number) {
  resetTestState();
  const container = document.createElement("div");
  container.style.width = `${widthPx}px`;
  container.style.overflow = "hidden";
  document.body.append(container);
  return {
    container,
    [Symbol.dispose]: () => container.remove(),
  };
}

function resetTestState() {
  state.olderCursor = null;
  state.threadId = "thread-a";
  state.error = null;
  state.isPending = false;
  state.projectFileReads = 0;
  state.refresh.mockClear();
  state.shells = [];
  state.projection = null;
  state.canOperateAtom = Atom.make(true);
  state.releasePermissionAtom = Atom.make(true);
  state.releaseCalls = [];
  state.interruptCalls = [];
  state.assetUrlResolver = null;
  state.assetRefreshCalls = [];
  useDiffPanelStore.setState({ byThreadKey: {}, branchBaseRefByThreadKey: {} });
  useRightPanelStore.setState({
    byThreadKey: {},
    threadPanelVisibilityByThreadKey: {},
    userActionRevisionByThreadKey: {},
    closeRevisionByThreadKey: {},
  });
  useUiStateStore.setState({ checklistCompact: true });
}

it("loads thread scratchpad via RPC with owners, wrapping, pagination, and thread switches", async () => {
  using mount = sizedContainer(220);
  state.data = {
    ...scratchpadFor(threadA, [
      { id: "p", text: "Pending owned task", status: "pending", owner: "Planner" },
      { id: "i", text: "In-progress owned task", status: "in_progress", owner: "Coder" },
      { id: "c", text: "Completed owned task", status: "completed", owner: "Reviewer" },
      { id: "l", text: state.longTask, status: "in_progress", owner: "WindowsPath" },
    ]),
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

  expect(mount.container.scrollWidth).toBeLessThanOrEqual(mount.container.clientWidth);
  await page.getByRole("button", { name: "Details" }).click();

  await expect.element(page.getByText("Planner", { exact: true })).toBeVisible();
  await expect.element(page.getByText("Coder", { exact: true })).toBeVisible();
  await expect.element(page.getByText("WindowsPath", { exact: true })).toBeVisible();
  await expect.element(page.getByText("Reviewer", { exact: true })).toBeVisible();
  const rows = mount.container.querySelectorAll("ul[aria-label='Thread checklist'] > li");
  expect(rows.length).toBe(4);
  expect(rows[0]?.textContent).toContain("Planner");
  expect(rows[0]?.textContent).toContain("Pending owned task");
  expect(rows[3]?.textContent).toContain(state.longTask);

  const longText = rows[3]?.querySelector("span.break-words");
  expect(longText?.className).toContain("break-words");
  expect(longText?.className).toContain("[overflow-wrap:anywhere]");
  expect(longText?.className).not.toContain("break-all");
  expect(longText?.className).not.toMatch(/truncate|line-clamp|ellipsis/);
  expect(rows[3]!.scrollWidth).toBeLessThanOrEqual(rows[3]!.clientWidth);

  await page.getByRole("button", { name: "Scratchpad Show" }).click();
  await expect.element(page.getByText("Newest note")).toBeVisible();
  expect(mount.container.querySelector("[data-thread-scratchpad-notes]")).not.toBeNull();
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

it.each([220, 280])(
  "keeps Mission Control sections free of horizontal overflow at %dpx",
  async (widthPx) => {
    using mount = sizedContainer(widthPx);
    const registry = AtomRegistry.make();
    const longFile = "apps/web/src/components/chat/" + "very-long-segment-".repeat(6) + "Panel.tsx";

    state.shells = [
      makeChildShell({
        id: childActiveId,
        title: "Designer: implement-mission-control-narrow-panel-layout-check",
        status: "running",
      }),
      makeChildShell({
        id: childDoneId,
        title: "Coder: contracts-and-mission-control-runtime",
        status: "completed",
      }),
    ];

    const reservations: OrchestrationV2FileReservation[] = [
      {
        id: "res-1",
        teamThreadId: threadA,
        ownerThreadId: childActiveId,
        ownerLabel: "Designer",
        root: "C:/Github/EgressCode",
        files: [longFile],
        mode: "block",
        createdAt: "2026-11-22T00:00:00.000Z",
        expiresAt: null,
        releasedAt: null,
      },
      {
        id: "res-2",
        teamThreadId: threadA,
        ownerThreadId: childDoneId,
        ownerLabel: "Coder",
        root: "C:/Github/EgressCode",
        files: [longFile],
        mode: "warn",
        createdAt: "2026-11-22T00:01:00.000Z",
        expiresAt: null,
        releasedAt: null,
      },
    ];

    const receipt: CompletionReceiptSummary = {
      id: "rcpt-1",
      taskId: NodeId.make("task-1"),
      childThreadId: childDoneId,
      checklistItemId: "p3-8",
      ownerRole: "Designer",
      baseSha: "ac4e9c8587a31a59ae128422dcde4421637d66cd",
      headSha: "1234567890abcdef1234567890abcdef12345678",
      root: "C:/Github/EgressCode",
      files: [longFile],
      additions: 42,
      deletions: 7,
      status: "passed",
      checks: [
        {
          source: "typecheck",
          exitCode: 0,
          durationMs: 1200,
          errorCount: 0,
          warningCount: 0,
        },
      ],
      completedAt: "2026-11-22T00:05:00.000Z",
    };

    state.data = {
      teamThreadId: threadA,
      exists: true,
      notes: "Notes",
      entries: [
        {
          text: 'Captured narrow layout screenshot.\n<!-- ec-snapshot:v1 attachmentId="att-1" kind="workbench" title="Narrow Layout Verification" -->',
          author: "Designer",
          heading: "Narrow layout pass",
          timestamp: "2026-11-22T00:05:00.000Z",
          structured: true,
        },
      ],
      checklist: [
        { id: "p3-1", text: "Contracts runtime", status: "completed", owner: "Coder" },
        {
          id: "p3-8",
          text: "Mission Control panel",
          status: "pending",
          owner: "Designer",
          root: "C:/Github/EgressCode/apps/web",
          files: [longFile, "apps/web/src/index.css"],
          dependsOn: ["p3-1"],
          verifyCmd:
            "vp.cmd test run src/components/chat/ThreadDetailsScratchpadPanel.browser.test.tsx",
          acceptanceCriteria: "Zero overflow at 220px and 280px",
          baseSha: "ac4e9c8587a31a59ae128422dcde4421637d66cd",
        },
      ],
      reservations,
      receipts: [receipt],
    };

    state.assetUrlResolver = () => ({
      _tag: "Success",
      url: PIXEL,
      expiresAt: FIXED_EXPIRES_AT,
    });

    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <ThreadDetailsScratchpadPanel
          environmentId={environmentId}
          threadId={threadA}
          workspaceMutationId={null}
          composerDraftTarget={{ environmentId, threadId: threadA }}
        />
      </RegistryContext.Provider>,
      { container: mount.container },
    );

    expect(mount.container.scrollWidth).toBeLessThanOrEqual(mount.container.clientWidth);
    for (const item of mount.container.querySelectorAll("li")) {
      expect(item.scrollWidth).toBeLessThanOrEqual(item.clientWidth);
    }

    await screen.getByRole("button", { name: "Details" }).click();
    await screen.getByRole("button", { name: /Files \(2\)/ }).click();
    await screen.getByRole("button", { name: "Criteria" }).click();
    await screen.getByRole("button", { name: "Scratchpad Show" }).click();

    await expect.element(screen.getByText("Zero overflow at 220px and 280px")).toBeVisible();
    await expect.element(screen.getByText("Narrow Layout Verification")).toBeVisible();

    expect(mount.container.scrollWidth).toBeLessThanOrEqual(mount.container.clientWidth);
    for (const item of mount.container.querySelectorAll("li")) {
      expect(item.scrollWidth).toBeLessThanOrEqual(item.clientWidth);
    }
    // Static status icons only: zero GPU-spiking pulse/spin animations in child runs strip.
    const childRunsStrip = mount.container.querySelector(
      "[data-slot='mission-control-child-runs']",
    );
    expect(childRunsStrip?.innerHTML).not.toMatch(/animate-spin|animate-pulse/);
  },
);

it("supports child run Stop permission gating and reservation Release action", async () => {
  using mount = sizedContainer(280);
  const registry = AtomRegistry.make();

  state.shells = [
    makeChildShell({ id: childActiveId, title: "Active Coder Run", status: "running" }),
    makeChildShell({ id: childDoneId, title: "Finished Planner Run", status: "completed" }),
  ];

  const reservations: OrchestrationV2FileReservation[] = [
    {
      id: "res-block",
      teamThreadId: threadA,
      ownerThreadId: childActiveId,
      ownerLabel: "Coder",
      root: "C:/Github/EgressCode",
      files: ["apps/web/src/components/chat/ThreadDetailsScratchpadPanel.tsx"],
      mode: "block",
      createdAt: "2026-11-22T00:00:00.000Z",
      expiresAt: null,
      releasedAt: null,
    },
  ];

  state.data = {
    teamThreadId: threadA,
    exists: true,
    notes: "",
    checklist: [],
    reservations,
  };

  state.canOperateAtom = Atom.make(true);
  state.releasePermissionAtom = Atom.make(true);

  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <ThreadDetailsScratchpadPanel
        environmentId={environmentId}
        threadId={threadA}
        workspaceMutationId={null}
        composerDraftTarget={{ environmentId, threadId: threadA }}
      />
    </RegistryContext.Provider>,
    { container: mount.container },
  );

  // Active run pinned above collapsible finished run.
  await expect.element(screen.getByText("Active Coder Run")).toBeVisible();
  await expect.element(screen.getByText("Finished runs (1)")).toBeVisible();

  const stopButton = screen.getByRole("button", { name: "Stop Active Coder Run" });
  await expect.element(stopButton).toBeEnabled();
  await stopButton.click();
  expect(state.interruptCalls).toEqual([{ threadId: childActiveId }]);

  const releaseButton = screen.getByRole("button", { name: "Release reservation Coder" });
  await expect.element(releaseButton).toBeEnabled();
  await releaseButton.click();
  expect(state.releaseCalls).toEqual([{ threadId: threadA, reservationId: "res-block" }]);

  // Unauthorized connection disables both Stop and Release.
  registry.set(state.canOperateAtom, false);
  registry.set(state.releasePermissionAtom, false);

  await expect
    .element(screen.getByRole("button", { name: "Stop Active Coder Run" }))
    .toBeDisabled();
  await expect
    .element(screen.getByRole("button", { name: "Release reservation Coder" }))
    .toBeDisabled();
});

it.each([false, true])(
  "computes Plan DAG readiness and opens receipts with long localized badge text enabled: %s",
  async (localized) => {
    using mount = sizedContainer(280);
    const longStatus = "TeilweiseUnverifizierterAbschlussbelegOhneBestätigungDerPrüfung".repeat(3);
    const translations = {
      de: { "386f700c89126cd0": longStatus },
    };
    const receipt: CompletionReceiptSummary = {
      id: "rcpt-dag",
      taskId: NodeId.make("task-dag"),
      childThreadId: childDoneId,
      checklistItemId: "task-ready",
      ownerRole: "Coder",
      baseSha: "abcdef1234567890",
      headSha: "1234567890abcdef",
      root: "C:/Github/EgressCode",
      files: ["apps/web/src/components/chat/ThreadDetailsScratchpadPanel.tsx"],
      additions: 15,
      deletions: 3,
      status: "partial",
      finalEditEpoch: 2,
      checks: [
        {
          source: "lint",
          exitCode: 0,
          durationMs: 420,
          errorCount: 0,
          warningCount: 0,
        },
      ],
      completedAt: "2026-11-22T00:10:00.000Z",
    };

    state.data = {
      teamThreadId: threadA,
      exists: true,
      notes: "",
      checklist: [
        { id: "task-base", text: "Base prerequisite", status: "completed", owner: "Coder" },
        {
          id: "task-ready",
          text: "Build Mission Control",
          status: "pending",
          owner: "Designer",
          dependsOn: ["task-base"],
          candidateReview: { status: "stale", targetReceiptId: "a".repeat(64) },
          checkoutEvidence: {
            runId: "run-dag",
            root: "C:/Github/EgressCode",
            baseSha: "abcdef1234567890",
            headSha: "1234567890abcdef",
            digest: "b".repeat(64),
            recordedAt: "2026-11-22T00:10:00.000Z",
            outcome: "passed",
            freshness: "current",
          },
          baseSha: "abcdef1234567890",
          files: ["apps/web/src/components/chat/ThreadDetailsScratchpadPanel.tsx"],
          verifyCmd: "vp.cmd run typecheck",
        },
        {
          id: "task-blocked",
          text: "Independent review",
          status: "pending",
          owner: "Reviewer",
          dependsOn: ["task-ready"],
        },
      ],
      receipts: [receipt],
    };

    const panel = (
      <ThreadDetailsScratchpadPanel
        environmentId={environmentId}
        threadId={threadA}
        workspaceMutationId={null}
        composerDraftTarget={{ environmentId, threadId: threadA }}
      />
    );
    await using screen = await render(
      localized ? (
        <GTProvider locale="de" translations={translations}>
          {panel}
        </GTProvider>
      ) : (
        panel
      ),
      { container: mount.container },
    );

    await screen.getByRole("button", { name: "Details" }).click();
    await expect.element(screen.getByText("Ready", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("Blocked", { exact: true })).toBeVisible();

    if (localized) {
      const badge = screen.getByText(`Child receipt · ${longStatus}`);
      await expect.element(badge).toBeVisible();
      const element = badge.element();
      const bounds = element.getBoundingClientRect();
      expect(bounds.height).toBeGreaterThan(30);
      expect(bounds.right).toBeLessThanOrEqual(mount.container.getBoundingClientRect().right);
      return;
    }

    // Clicking dependency chip highlights target row.
    await screen.getByRole("button", { name: "Jump to dependency task-ready" }).click();
    const readyRow = mount.container.querySelector("[data-checklist-item-id='task-ready']");
    expect(readyRow?.getAttribute("data-highlighted")).toBe("true");

    // Clicking Verify This Diff pins diff panel store and opens Diff right panel.
    await screen.getByRole("button", { name: "Verify This Diff" }).click();
    const threadRef = { environmentId, threadId: threadA };
    const diffSelection = selectThreadDiffPanelSelection(
      useDiffPanelStore.getState().byThreadKey,
      threadRef,
    );
    expect(diffSelection).toMatchObject({
      kind: "task-pin",
      checklistItemId: "task-ready",
      baseSha: "abcdef1234567890",
      files: ["apps/web/src/components/chat/ThreadDetailsScratchpadPanel.tsx"],
      receiptId: "rcpt-dag",
    });
    expect(selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, threadRef)).toBe(
      "diff",
    );

    await expect.element(screen.getByText("Child receipt · Partial, unverified")).toBeVisible();
    await expect.element(screen.getByText("Candidate review · Stale")).toBeVisible();
    await expect.element(screen.getByText("Integrated checkout · Passed")).toBeVisible();
    const verificationRow = readyRow?.querySelector("[data-slot='checklist-verification-row']");
    const scopeBadges = Array.from(
      verificationRow?.querySelectorAll("[data-verification-scope]") ?? [],
    );
    expect(scopeBadges).toHaveLength(3);
    const bounds = verificationRow!.getBoundingClientRect();
    for (const badge of scopeBadges) {
      expect(badge.getBoundingClientRect().right).toBeLessThanOrEqual(bounds.right);
    }

    const receiptButton = screen.getByRole("button", { name: "Receipt", exact: true });
    (receiptButton.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByText("Verification checks")).toBeVisible();
    await expect.element(page.getByText("Lint · Historical")).toBeVisible();
    await expect.element(page.getByText("No checks recorded after the final edit.")).toBeVisible();
    await expect.element(page.getByText("exit 0")).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByText("Verification checks")).not.toBeInTheDocument();
    await expect.element(receiptButton).toHaveFocus();
  },
);

it("filters scratchpad by author/search with Reset filters, opens snapshot in ExpandedImageDialog with Enter/Escape focus restore, and renders safe fallbacks", async () => {
  using mount = sizedContainer(280);
  state.data = {
    teamThreadId: threadA,
    exists: true,
    notes: "Combined notes",
    entries: [
      {
        text: 'Workbench snapshot verified.\n<!-- ec-snapshot:v1 attachmentId="att-ok" kind="workbench" title="Mission Control Preview" -->\n![Broken host file](C:\\Users\\alice\\secret.png)',
        author: "Designer",
        heading: "UI snapshot check",
        timestamp: "2026-11-22T00:05:00.000Z",
        structured: true,
      },
      {
        text: "API contract locked.\n![Missing workspace asset](docs/missing.png)",
        author: "Coder",
        heading: "Contract handoff",
        timestamp: "2026-11-22T00:06:00.000Z",
        structured: true,
      },
    ],
    checklist: [],
  };

  state.assetUrlResolver = (resource) => {
    if (resource?._tag === "attachment" && resource.attachmentId === "att-ok") {
      return { _tag: "Success", url: PIXEL, expiresAt: FIXED_EXPIRES_AT };
    }
    if (resource?._tag === "workspace-file") {
      return { _tag: "Failure" };
    }
    return { _tag: "Failure" };
  };

  await using screen = await render(
    <ThreadDetailsScratchpadPanel
      environmentId={environmentId}
      threadId={threadA}
      workspaceMutationId={null}
      composerDraftTarget={{ environmentId, threadId: threadA }}
    />,
    { container: mount.container },
  );

  await screen.getByRole("button", { name: "Scratchpad Show" }).click();

  // Safe fallback for unsupported-local-path and zero raw local path in any <img src>.
  await expect
    .element(
      screen.getByText(
        "Local disk paths cannot be previewed directly. Publish this image as an attachment or workspace file.",
      ),
    )
    .toBeVisible();
  for (const img of mount.container.querySelectorAll("img")) {
    const src = img.getAttribute("src") ?? "";
    expect(src).not.toMatch(/^file:|^[A-Za-z]:\\|^\/Users\//i);
  }

  // Fallback card with Retry for failed workspace-file URL.
  await expect.element(screen.getByText("Snapshot preview unavailable.")).toBeVisible();
  await screen.getByRole("button", { name: "Retry" }).click();
  expect(state.assetRefreshCalls.length).toBe(1);

  // Keyboard Enter on snapshot card opens ExpandedImageDialog; Escape closes and restores focus.
  const snapshotCard = screen.getByRole("button", {
    name: "Expand snapshot Mission Control Preview",
  });
  (snapshotCard.element() as HTMLElement).focus();
  await expect.element(snapshotCard).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await expect
    .element(page.getByRole("button", { name: "Back, close image preview" }))
    .toHaveFocus();
  await userEvent.keyboard("{Escape}");
  await expect.element(snapshotCard).toHaveFocus();

  // Author filter + search + Reset filters reverse state.
  await screen.getByRole("button", { name: "Coder", exact: true }).click();
  await expect.element(screen.getByText("Contract handoff")).toBeVisible();
  expect(mount.container.textContent).not.toContain("UI snapshot check");

  const searchInput = screen.getByRole("searchbox", { name: "Search scratchpad notes" });
  await userEvent.fill(searchInput, "does-not-match-anything");
  await expect.element(screen.getByText("No notes match the active filters.")).toBeVisible();

  await screen.getByRole("button", { name: "Reset filters" }).first().click();
  await expect.element(screen.getByText("UI snapshot check")).toBeVisible();
  await expect.element(screen.getByText("Contract handoff")).toBeVisible();
});

it("renders each delegate's title and assigned role after workflow member expansion", async () => {
  using mount = sizedContainer(280);
  const registry = AtomRegistry.make();
  const startedAt = DateTime.makeUnsafe("2026-11-22T00:00:00.000Z");
  const completedAt = DateTime.makeUnsafe("2026-11-22T00:01:30.000Z");
  const inspectRun = {
    id: NodeId.make("subagent-inspect"),
    threadId: threadA,
    runId: RunId.make("run-parent"),
    parentNodeId: NodeId.make("node-parent"),
    origin: "app_owned",
    createdBy: "agent",
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerThreadId: null,
    childThreadId: childDoneId,
    nativeTaskRef: null,
    prompt: "Act as the review sub-agent for this task.\n\nCheck the sidebar.",
    title: "Inspect sidebar",
    assignedRole: "inspector",
    model: "gpt-5.4",
    status: "completed",
    result: "Done.",
    startedAt,
    completedAt,
    updatedAt: completedAt,
  } satisfies OrchestrationV2Subagent;

  state.data = scratchpadFor(threadA, []);
  state.shells = [
    makeChildShell({ id: childDoneId, title: "Check the sidebar", status: "completed" }),
    makeChildShell({
      id: ThreadId.make("legacy-child"),
      title: "Renamed review",
      status: "completed",
    }),
  ];
  state.projection = {
    subagents: [
      {
        ...inspectRun,
        id: NodeId.make("workflow-coordinator"),
        childThreadId: null,
        prompt: "Run checks",
        title: "Run checks",
        workflow: {
          phases: [],
          agents: [{ index: 0, label: "Workflow member", state: "completed" }],
        },
      },
      inspectRun,
      {
        ...inspectRun,
        id: NodeId.make("legacy-task"),
        childThreadId: ThreadId.make("legacy-child"),
        assignedRole: undefined,
        title: "Original review",
      },
      {
        ...inspectRun,
        id: NodeId.make("subagent-review"),
        childThreadId: ThreadId.make("child-review"),
        prompt: "Check the access changes.",
        title: "Review access",
        assignedRole: "review",
      },
    ],
  };

  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <ThreadDetailsScratchpadPanel
        environmentId={environmentId}
        threadId={threadA}
        workspaceMutationId={null}
        composerDraftTarget={{ environmentId, threadId: threadA }}
      />
    </RegistryContext.Provider>,
    { container: mount.container },
  );

  await screen.getByRole("button", { name: "Finished runs (3)" }).click();
  const finished = screen.getByRole("list", { name: "Finished child runs" });
  await expect.element(finished).toBeVisible();
  expect(
    Array.from(finished.element().querySelectorAll("li"), (row) => ({
      title: row.querySelector("button")?.textContent,
      role: row.querySelector("[data-slot='badge']")?.textContent,
    })),
  ).toEqual([
    { title: expect.stringContaining("Inspect sidebar"), role: "inspector" },
    { title: expect.stringContaining("Renamed review"), role: "Reviewer" },
    { title: expect.stringContaining("Review access"), role: "Reviewer" },
  ]);
});

it("renders inspector and planner role badges without [[egresscode:*]] markers, dedupes mixed-case author pills, and renders Markdown scratchpad bodies", async () => {
  using mount = sizedContainer(280);
  const registry = AtomRegistry.make();
  const inspectorChildId = ThreadId.make("child-inspector");
  const plannerChildId = ThreadId.make("child-planner");
  const startedAt = DateTime.makeUnsafe("2026-11-22T00:00:00.000Z");
  const completedAt = DateTime.makeUnsafe("2026-11-22T00:01:30.000Z");

  state.shells = [
    makeChildShell({
      id: inspectorChildId,
      title: formatSubagentDisplayTitle(
        "[[egresscode:leaf-inspector:v1]]\n\nSurvey sidebar polish surfaces",
      ),
      status: "completed",
    }),
  ];

  const makeProjectedSubagent = (input: {
    readonly id: string;
    readonly childThreadId: ThreadId;
    readonly prompt: string;
    readonly title: string | null;
  }): OrchestrationV2Subagent => ({
    id: NodeId.make(input.id),
    threadId: threadA,
    runId: RunId.make("run-parent"),
    parentNodeId: NodeId.make("node-parent"),
    origin: "app_owned",
    createdBy: "agent",
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerThreadId: null,
    childThreadId: input.childThreadId,
    nativeTaskRef: null,
    prompt: input.prompt,
    title: input.title,
    model: "gpt-5.4",
    status: "completed",
    result: "Done.",
    startedAt,
    completedAt,
    updatedAt: completedAt,
  });

  state.projection = {
    subagents: [
      makeProjectedSubagent({
        id: "subagent-inspector",
        childThreadId: inspectorChildId,
        title: null,
        prompt:
          "[[egresscode:leaf-inspector:v1]]\n\nAct as the Inspector leaf sub-agent for this task.\n\nSurvey sidebar polish surfaces",
      }),
      makeProjectedSubagent({
        id: "subagent-planner",
        childThreadId: plannerChildId,
        title: null,
        prompt: "[[egresscode:planner:v1]]\n\nPlan wave 1 checklist items",
      }),
    ],
  };

  state.data = {
    teamThreadId: threadA,
    exists: true,
    notes: "Notes",
    entries: [
      {
        text: [
          "Shipped **bold summary** with `inlineCode`:",
          "",
          "- First bullet item",
          "- Second bullet item",
          "",
          '<!-- ec-snapshot:v1 attachmentId="att-md" kind="workbench" title="Markdown Card Shot" -->',
        ].join("\n"),
        author: "Coder",
        heading: "Wave 1 update",
        timestamp: "2026-11-22T00:05:00.000Z",
        structured: true,
      },
      {
        text: "Follow-up from lowercase coder.",
        author: "coder",
        heading: "Wave 1 follow-up",
        timestamp: "2026-11-22T00:06:00.000Z",
        structured: true,
      },
      {
        text: "Independent verification complete.",
        author: "Reviewer",
        heading: "Review pass",
        timestamp: "2026-11-22T00:07:00.000Z",
        structured: true,
      },
    ],
    checklist: [],
  };

  state.assetUrlResolver = () => ({
    _tag: "Success",
    url: PIXEL,
    expiresAt: FIXED_EXPIRES_AT,
  });

  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <ThreadDetailsScratchpadPanel
        environmentId={environmentId}
        threadId={threadA}
        workspaceMutationId={null}
        composerDraftTarget={{ environmentId, threadId: threadA }}
      />
    </RegistryContext.Provider>,
    { container: mount.container },
  );

  // Open collapsible Finished runs section and verify inspector + planner badges and clean titles.
  await screen.getByRole("button", { name: "Finished runs (2)" }).click();
  const finishedRunsList = mount.container.querySelector("ul[aria-label='Finished child runs']");
  expect(finishedRunsList?.textContent).toContain("inspector");
  expect(finishedRunsList?.textContent).toContain("planner");
  expect(finishedRunsList?.textContent).toContain("Survey sidebar polish surfaces");
  expect(finishedRunsList?.textContent).toContain("Plan wave 1 checklist items");
  expect(mount.container.textContent).not.toContain("[[egresscode:");

  // Expand Scratchpad and verify case-insensitive author pills keeping first-seen casing.
  await screen.getByRole("button", { name: "Scratchpad Show" }).click();
  const authorGroup = mount.container.querySelector("[aria-label='Filter notes by author']");
  const authorButtons = Array.from(authorGroup?.querySelectorAll("button") ?? []).map((button) =>
    button.textContent?.trim(),
  );
  expect(authorButtons).toEqual(["All", "Coder", "Reviewer"]);

  // Verify Markdown rendering via ChatMarkdown and upstream ec-snapshot stripping.
  const notesContainer = mount.container.querySelector("[data-thread-scratchpad-notes]");
  expect(notesContainer?.querySelector("strong")?.textContent).toBe("bold summary");
  expect(notesContainer?.querySelector("code")?.textContent).toBe("inlineCode");
  expect(notesContainer?.querySelectorAll("li").length).toBe(2);
  expect(notesContainer?.textContent).not.toContain("ec-snapshot");

  // Clicking the deduped "Coder" pill matches both "Coder" and "coder" entries.
  await screen.getByRole("button", { name: "Coder", exact: true }).click();
  await expect.element(screen.getByText("Wave 1 update")).toBeVisible();
  await expect.element(screen.getByText("Wave 1 follow-up")).toBeVisible();
  expect(mount.container.textContent).not.toContain("Review pass");
});
