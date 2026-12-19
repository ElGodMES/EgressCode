import { EnvironmentId, ProjectId, ThreadId } from "@egresscode/contracts";
import { scopedThreadKey, scopeThreadRef } from "@egresscode/client-runtime/environment";
import {
  THREAD_GROUPS_EXPANDED_KEY,
  THREAD_GROUPS_STORAGE_KEY,
} from "@egresscode/client-runtime/state/thread-groups";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { act, render } from "../../../test/render";
import { makeThreadFixture } from "../../test-fixtures";
import { SidebarThreadGroups } from "./SidebarThreadGroups";
import { threadGroupStore } from "./threadGroupStore";

const envA = EnvironmentId.make("env-a");
const envB = EnvironmentId.make("env-b");
const project1 = ProjectId.make("proj-1");
const project2 = ProjectId.make("proj-2");

const threadA = makeThreadFixture({
  environmentId: envA,
  projectId: project1,
  id: ThreadId.make("t-1"),
  title: "Alpha thread",
});
const threadB = makeThreadFixture({
  environmentId: envB,
  projectId: project2,
  id: ThreadId.make("t-1"),
  title: "Beta thread",
});
const hiddenThread = makeThreadFixture({
  environmentId: envA,
  projectId: project1,
  id: ThreadId.make("t-hidden"),
  title: "Hidden thread",
});

function setup() {
  window.localStorage.removeItem(THREAD_GROUPS_STORAGE_KEY);
  window.localStorage.removeItem(THREAD_GROUPS_EXPANDED_KEY);
  threadGroupStore.resetForTests();
}

describe("SidebarThreadGroups", () => {
  it("creates, renames, pins, groups across environments, navigates, and persists without affecting pins", async () => {
    setup();
    const onNavigateToThread = vi.fn();
    const envLabels = new Map([
      [envA, "Local"],
      [envB, "Remote"],
    ]);

    await using screen = await render(
      <SidebarThreadGroups
        threads={[threadA, threadB, hiddenThread]}
        hiddenThreadKeys={new Set([scopedThreadKey(scopeThreadRef(envA, hiddenThread.id))])}
        activeThreadKey={scopedThreadKey(scopeThreadRef(envA, threadA.id))}
        environmentLabelById={envLabels}
        onNavigateToThread={onNavigateToThread}
      />,
      { router: false },
    );

    const toggle = screen.getByTestId("sidebar-thread-groups-toggle");
    await userEvent.click(toggle);

    const createInput = screen.getByTestId("sidebar-thread-groups-create-input");
    await userEvent.fill(createInput, "Release");
    await userEvent.click(screen.getByTestId("sidebar-thread-groups-create-button"));

    await userEvent.fill(createInput, "Backlog");
    await userEvent.click(screen.getByTestId("sidebar-thread-groups-create-button"));

    const groups = threadGroupStore.getSnapshot().orderedGroups;
    expect(groups.map((group) => group.name)).toEqual(["Release", "Backlog"]);
    const releaseId = groups[0]!.id;
    const backlogId = groups[1]!.id;

    // Pin second group so it orders ahead of unpinned groups.
    await userEvent.click(screen.getByTestId(`sidebar-thread-group-pin-${backlogId}`));
    expect(threadGroupStore.getSnapshot().orderedGroups.map((group) => group.id)).toEqual([
      backlogId,
      releaseId,
    ]);

    // Rename group inline.
    await userEvent.click(screen.getByTestId(`sidebar-thread-group-rename-${releaseId}`));
    const renameInput = screen.getByTestId(`sidebar-thread-group-rename-input-${releaseId}`);
    await userEvent.fill(renameInput, "Ship 0.1.52");
    await userEvent.click(screen.getByRole("button", { name: "Save", exact: true }));
    expect(
      threadGroupStore.getSnapshot().state.groups.find((group) => group.id === releaseId)?.name,
    ).toBe("Ship 0.1.52");

    // Add current thread (env-a:t-1) and remote thread (env-b:t-1) sharing local thread id.
    await userEvent.click(screen.getByTestId(`sidebar-thread-group-add-current-${releaseId}`));
    const betaKey = scopedThreadKey(scopeThreadRef(envB, threadB.id));
    const selectBeforeAdd = screen
      .getByTestId(`sidebar-thread-group-select-${releaseId}`)
      .element();
    // Hidden thread must not be offered as an addable option.
    expect(selectBeforeAdd.textContent).not.toContain("Hidden thread");
    await userEvent.selectOptions(
      screen.getByTestId(`sidebar-thread-group-select-${releaseId}`),
      betaKey,
    );
    await userEvent.click(screen.getByTestId(`sidebar-thread-group-add-button-${releaseId}`));
    // With both visible threads added and the hidden thread excluded, no addable options remain.
    expect(
      screen.container.querySelector(`[data-testid="sidebar-thread-group-select-${releaseId}"]`),
    ).toBeNull();

    // Navigating uses the exact scoped ref.
    await userEvent.click(screen.getByTestId(`sidebar-thread-group-member-${betaKey}`));
    expect(onNavigateToThread).toHaveBeenCalledWith(scopeThreadRef(envB, threadB.id));

    // Existing thread pin fields remain untouched.
    expect(threadA.pinnedAt).toBeNull();
    expect(threadB.pinnedAt).toBeNull();

    // Persistence survives reload.
    const raw = window.localStorage.getItem(THREAD_GROUPS_STORAGE_KEY);
    expect(raw).toBeTruthy();
    act(() => {
      threadGroupStore.reload();
    });
    expect(threadGroupStore.getSnapshot().state.groups).toHaveLength(2);

    // Removing a group updates storage.
    await userEvent.click(screen.getByTestId(`sidebar-thread-group-remove-${backlogId}`));
    expect(threadGroupStore.getSnapshot().state.groups.map((group) => group.id)).toEqual([
      releaseId,
    ]);
  });

  it("retains unavailable memberships and hides hidden memberships while rendering safely", async () => {
    setup();
    const unavailableRef = scopeThreadRef(envB, ThreadId.make("offline-1"));
    const hiddenRef = scopeThreadRef(envA, hiddenThread.id);
    threadGroupStore.createGroup("Mixed");
    const groupId = threadGroupStore.getSnapshot().state.groups[0]!.id;
    threadGroupStore.addMember(groupId, unavailableRef);
    threadGroupStore.addMember(groupId, hiddenRef);

    window.localStorage.setItem(THREAD_GROUPS_EXPANDED_KEY, "true");

    await using screen = await render(
      <SidebarThreadGroups
        threads={[threadA, hiddenThread]}
        hiddenThreadKeys={new Set([scopedThreadKey(hiddenRef)])}
        activeThreadKey={null}
        environmentLabelById={new Map([[envA, "Local"]])}
        onNavigateToThread={vi.fn()}
      />,
      { router: false },
    );

    const unavailableKey = scopedThreadKey(unavailableRef);
    await expect
      .element(screen.getByTestId(`sidebar-thread-group-unavailable-${unavailableKey}`))
      .toBeInTheDocument();
    expect(screen.container.textContent).not.toContain("Hidden thread");
    expect(screen.container.textContent).not.toContain(hiddenThread.id);

    // Both memberships remain persisted in state.
    expect(threadGroupStore.getSnapshot().state.groups[0]?.members).toEqual([
      unavailableRef,
      hiddenRef,
    ]);
  });

  it("blocks writes and surfaces an alert for incompatible future storage versions", async () => {
    setup();
    const futurePayload = JSON.stringify({ version: 99, groups: [] });
    window.localStorage.setItem(THREAD_GROUPS_STORAGE_KEY, futurePayload);
    window.localStorage.setItem(THREAD_GROUPS_EXPANDED_KEY, "true");
    threadGroupStore.resetForTests();

    await using screen = await render(
      <SidebarThreadGroups
        threads={[threadA]}
        activeThreadKey={null}
        environmentLabelById={new Map([[envA, "Local"]])}
        onNavigateToThread={vi.fn()}
      />,
      { router: false },
    );

    await expect.element(screen.getByTestId("sidebar-thread-groups-error")).toBeInTheDocument();
    expect(threadGroupStore.createGroup("Should not overwrite")).toBe(false);
    expect(window.localStorage.getItem(THREAD_GROUPS_STORAGE_KEY)).toBe(futurePayload);
  });

  it("refreshes localStorage on first subscriber after unmount so cross-tab changes survive", async () => {
    setup();
    window.localStorage.setItem(THREAD_GROUPS_EXPANDED_KEY, "true");

    {
      await using firstScreen = await render(
        <SidebarThreadGroups
          threads={[threadA]}
          activeThreadKey={null}
          environmentLabelById={new Map([[envA, "Local"]])}
          onNavigateToThread={vi.fn()}
        />,
        { router: false },
      );

      await userEvent.fill(firstScreen.getByTestId("sidebar-thread-groups-create-input"), "Local");
      await userEvent.click(firstScreen.getByTestId("sidebar-thread-groups-create-button"));
      expect(threadGroupStore.getSnapshot().state.groups.map((group) => group.name)).toEqual([
        "Local",
      ]);
    }

    // Simulate another tab editing storage while the sidebar section is unmounted (e.g. searching).
    const existing = JSON.parse(window.localStorage.getItem(THREAD_GROUPS_STORAGE_KEY)!) as {
      version: number;
      groups: Array<{ id: string; name: string; pinned: boolean; members: unknown[] }>;
    };
    const crossTabPayload = JSON.stringify({
      version: 1,
      groups: [
        ...existing.groups,
        { id: "remote-group", name: "From other tab", pinned: false, members: [] },
      ],
    });
    window.localStorage.setItem(THREAD_GROUPS_STORAGE_KEY, crossTabPayload);

    await using secondScreen = await render(
      <SidebarThreadGroups
        threads={[threadA]}
        activeThreadKey={null}
        environmentLabelById={new Map([[envA, "Local"]])}
        onNavigateToThread={vi.fn()}
      />,
      { router: false },
    );

    await expect
      .element(secondScreen.getByTestId("sidebar-thread-group-remote-group"))
      .toBeInTheDocument();

    await userEvent.fill(secondScreen.getByTestId("sidebar-thread-groups-create-input"), "After");
    await userEvent.click(secondScreen.getByTestId("sidebar-thread-groups-create-button"));

    expect(threadGroupStore.getSnapshot().state.groups.map((group) => group.name)).toEqual([
      "Local",
      "From other tab",
      "After",
    ]);
    const persisted = JSON.parse(window.localStorage.getItem(THREAD_GROUPS_STORAGE_KEY)!) as {
      groups: Array<{ name: string }>;
    };
    expect(persisted.groups.map((group) => group.name)).toEqual([
      "Local",
      "From other tab",
      "After",
    ]);
  });

  it("treats archived web shells as unavailable while retaining membership", async () => {
    setup();
    const archivedThread = makeThreadFixture({
      environmentId: envA,
      projectId: project1,
      id: ThreadId.make("t-archived"),
      title: "Archived thread",
      archivedAt: "2026-01-02T00:00:00.000Z",
    });
    const archivedRef = scopeThreadRef(envA, archivedThread.id);
    const archivedKey = scopedThreadKey(archivedRef);

    threadGroupStore.createGroup("With archived");
    threadGroupStore.createGroup("Target");
    const [withArchivedGroup, targetGroup] = threadGroupStore.getSnapshot().state.groups;
    threadGroupStore.addMember(withArchivedGroup!.id, archivedRef);
    window.localStorage.setItem(THREAD_GROUPS_EXPANDED_KEY, "true");

    await using screen = await render(
      <SidebarThreadGroups
        threads={[threadA, archivedThread]}
        activeThreadKey={archivedKey}
        environmentLabelById={new Map([[envA, "Local"]])}
        onNavigateToThread={vi.fn()}
      />,
      { router: false },
    );

    await expect
      .element(screen.getByTestId(`sidebar-thread-group-unavailable-${archivedKey}`))
      .toBeInTheDocument();
    expect(
      screen.container.querySelector(`[data-testid="sidebar-thread-group-member-${archivedKey}"]`),
    ).toBeNull();
    expect(
      screen.container.querySelector(
        `[data-testid="sidebar-thread-group-add-current-${targetGroup!.id}"]`,
      ),
    ).toBeNull();
    expect(
      screen.getByTestId(`sidebar-thread-group-select-${targetGroup!.id}`).element().textContent,
    ).not.toContain("Archived thread");
    expect(threadGroupStore.getSnapshot().state.groups[0]?.members).toEqual([archivedRef]);
  });

  it("adds the actual scoped route thread when activeThreadKey points to a delegated child", async () => {
    setup();
    const delegatedChild = makeThreadFixture({
      environmentId: envA,
      projectId: project1,
      id: ThreadId.make("t-child"),
      title: "Delegated child",
      delegatedFrom: { ...scopeThreadRef(envA, threadA.id), title: threadA.title },
    });
    const childRef = scopeThreadRef(envA, delegatedChild.id);
    threadGroupStore.createGroup("Delegated");
    const groupId = threadGroupStore.getSnapshot().state.groups[0]!.id;
    window.localStorage.setItem(THREAD_GROUPS_EXPANDED_KEY, "true");

    await using screen = await render(
      <SidebarThreadGroups
        threads={[threadA, delegatedChild]}
        activeThreadKey={scopedThreadKey(childRef)}
        environmentLabelById={new Map([[envA, "Local"]])}
        onNavigateToThread={vi.fn()}
      />,
      { router: false },
    );

    await userEvent.click(screen.getByTestId(`sidebar-thread-group-add-current-${groupId}`));
    expect(threadGroupStore.getSnapshot().state.groups[0]?.members).toEqual([childRef]);
  });

  it("clears stale picker selection and disables add when the selected thread is archived", async () => {
    setup();
    threadGroupStore.createGroup("Picker");
    const groupId = threadGroupStore.getSnapshot().state.groups[0]!.id;
    window.localStorage.setItem(THREAD_GROUPS_EXPANDED_KEY, "true");

    const alphaRef = scopeThreadRef(envA, threadA.id);
    const alphaKey = scopedThreadKey(alphaRef);
    const betaRef = scopeThreadRef(envB, threadB.id);
    const betaKey = scopedThreadKey(betaRef);
    const envLabels = new Map([
      [envA, "Local"],
      [envB, "Remote"],
    ]);

    await using screen = await render(
      <SidebarThreadGroups
        threads={[threadA, threadB]}
        activeThreadKey={null}
        environmentLabelById={envLabels}
        onNavigateToThread={vi.fn()}
      />,
      { router: false },
    );

    const select = screen.getByTestId(`sidebar-thread-group-select-${groupId}`);
    const addButton = screen.getByTestId(`sidebar-thread-group-add-button-${groupId}`);

    await userEvent.selectOptions(select, alphaKey);
    expect((select.element() as HTMLSelectElement).value).toBe(alphaKey);
    await expect.element(addButton).toBeEnabled();

    const archivedAlpha = { ...threadA, archivedAt: "2026-01-02T00:00:00.000Z" };
    await screen.rerender(
      <SidebarThreadGroups
        threads={[archivedAlpha, threadB]}
        activeThreadKey={null}
        environmentLabelById={envLabels}
        onNavigateToThread={vi.fn()}
      />,
    );

    expect(select.element().textContent).not.toContain("Alpha thread");
    expect((select.element() as HTMLSelectElement).value).toBe("");
    await expect.element(addButton).toBeDisabled();

    // Direct DOM click must not persist the archived selection.
    (addButton.element() as HTMLButtonElement).click();
    expect(threadGroupStore.getSnapshot().state.groups[0]?.members).toEqual([]);

    // Selecting an eligible option re-enables Add and persists only that thread.
    await userEvent.selectOptions(select, betaKey);
    await expect.element(addButton).toBeEnabled();
    await userEvent.click(addButton);
    expect(threadGroupStore.getSnapshot().state.groups[0]?.members).toEqual([betaRef]);
  });
});
