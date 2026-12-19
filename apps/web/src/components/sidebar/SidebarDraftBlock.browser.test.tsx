import { scopeProjectRef, scopeThreadRef } from "@egresscode/client-runtime/environment";
import { EnvironmentId, MessageId, ProjectId, ThreadId } from "@egresscode/contracts";
import { Profiler } from "react";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import { formatAssistantCitationForComposer } from "../../composer-logic";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { appendPendingKeys, clearPendingKeysWhere, setPendingKeys } from "../chat/pendingKeys";
import { SidebarDraftBlock } from "./SidebarDraftBlock";

it("keeps draft previews current through edits, promotion and removal", async () => {
  const initial = useComposerDraftStore.getState();
  using _store = {
    [Symbol.dispose]: () => useComposerDraftStore.setState(initial, true),
  };
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
  const environmentId = EnvironmentId.make("draft-preview-environment");
  const projectRef = scopeProjectRef(environmentId, ProjectId.make("draft-preview-project"));
  const draftId = DraftId.make("draft-preview");
  const threadId = ThreadId.make("draft-preview-thread");
  const onRender = vi.fn();
  await using screen = await render(
    <Profiler id="draft-block" onRender={onRender}>
      <ul>
        <SidebarDraftBlock
          projectByKey={new Map()}
          projectDisplayNameByKey={new Map()}
          scopedProjectKeys={null}
          routeDraftId={null}
          onNavigateToDraft={vi.fn()}
          onDraftContextMenu={vi.fn()}
        />
      </ul>
    </Profiler>,
  );
  const row = screen.getByTestId("sidebar-draft-row");
  await expect.element(row).not.toBeInTheDocument();

  await act(() => {
    initial.setProjectDraftThreadId(projectRef, draftId, { threadId });
    initial.setPrompt(draftId, "First draft preview");
  });
  await expect.element(row).toHaveAccessibleName("First draft preview, Unsent draft");

  const rendersBeforeOtherComposer = onRender.mock.calls.length;
  await act(() =>
    initial.setPrompt(scopeThreadRef(environmentId, ThreadId.make("other")), "Other composer"),
  );
  expect(onRender).toHaveBeenCalledTimes(rendersBeforeOtherComposer);
  await act(() => initial.setPrompt(draftId, "Updated draft preview"));
  await expect.element(row).toHaveAccessibleName("Updated draft preview, Unsent draft");

  const quote = "Cache the parsed config per worktree.";
  const citation = formatAssistantCitationForComposer({
    version: 1,
    environmentId,
    threadId: ThreadId.make("source-thread"),
    messageId: MessageId.make("source-message"),
    text: quote,
    start: 0,
    end: quote.length,
    prefix: "",
    suffix: "",
  });
  await act(() => initial.setPrompt(draftId, `${citation}Why per worktree?`));
  await expect.element(row).toHaveAccessibleName(`${quote} Why per worktree?, Unsent draft`);

  await act(() => initial.markDraftThreadPromoting(draftId));
  await expect.element(row).not.toBeInTheDocument();
  await act(() => initial.clearDraftThread(draftId));

  const nextDraftId = DraftId.make("next-draft-preview");
  await act(() => {
    initial.setProjectDraftThreadId(projectRef, nextDraftId, { threadId: ThreadId.make("next") });
    initial.setPrompt(nextDraftId, "Next draft preview");
  });
  await expect.element(row).toHaveAccessibleName("Next draft preview, Unsent draft");
  await act(() => initial.clearDraftThread(nextDraftId));
  await expect.element(row).not.toBeInTheDocument();
});

it("keeps a displaced pending-only draft visible and navigable until its keys clear", async () => {
  const initial = useComposerDraftStore.getState();
  using _store = {
    [Symbol.dispose]: () => {
      clearPendingKeysWhere(() => true);
      useComposerDraftStore.setState(initial, true);
    },
  };
  clearPendingKeysWhere(() => true);
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
  const environmentId = EnvironmentId.make("draft-pending-environment");
  const projectRef = scopeProjectRef(environmentId, ProjectId.make("draft-pending-project"));
  const firstDraftId = DraftId.make("draft-pending-first");
  const secondDraftId = DraftId.make("draft-pending-second");
  const onNavigateToDraft = vi.fn();
  const viewFor = (routeDraftId: string | null) => (
    <ul>
      <SidebarDraftBlock
        projectByKey={new Map()}
        projectDisplayNameByKey={new Map()}
        scopedProjectKeys={null}
        routeDraftId={routeDraftId}
        onNavigateToDraft={onNavigateToDraft}
        onDraftContextMenu={vi.fn()}
      />
    </ul>
  );
  await using screen = await render(viewFor(firstDraftId));
  const row = screen.getByTestId("sidebar-draft-row");
  await act(() => {
    initial.setProjectDraftThreadId(projectRef, firstDraftId, {
      threadId: ThreadId.make("thread-pending-first"),
    });
    setPendingKeys(
      firstDraftId,
      appendPendingKeys(
        [],
        [
          {
            name: "OPENAI_API_KEY",
            value: "sk-proj-syntheticpending1234",
            text: "OPENAI_API_KEY=sk-proj-syntheticpending1234",
          },
        ],
      ),
    );
  });
  await act(() => {
    initial.setProjectDraftThreadId(projectRef, secondDraftId, {
      threadId: ThreadId.make("thread-pending-second"),
    });
  });
  await screen.rerender(viewFor(secondDraftId));
  await expect.element(row).toBeVisible();
  await expect
    .element(row)
    .toHaveAccessibleName("Review pasted keys before sending., Unsent draft");
  await row.click();
  expect(onNavigateToDraft).toHaveBeenCalledExactlyOnceWith(firstDraftId);

  await act(() => setPendingKeys(firstDraftId, []));
  await expect.element(row).not.toBeInTheDocument();
});
