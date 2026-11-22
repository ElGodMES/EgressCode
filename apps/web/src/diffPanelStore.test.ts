import { EnvironmentId, ThreadId, TurnItemId } from "@egresscode/contracts";
import * as DateTime from "effect/DateTime";
import { scopedThreadKey } from "@egresscode/client-runtime/environment";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import {
  resolveToolCallDiffTarget,
  useDiffPanelSessionStore,
  useDiffPanelStore,
} from "./diffPanelStore";

describe("diffPanelStore", () => {
  beforeEach(() => {
    useDiffPanelStore.setState({
      byThreadKey: {},
      branchBaseRefByThreadKey: {},
    });
    useDiffPanelSessionStore.setState({
      collapsedFileKeysByScopeKey: {},
      verifyRequestIdByThreadKey: {},
    });
  });

  it("keeps a tool call selection independent of checkpoints and allows returning to Git changes", () => {
    const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };
    const target = {
      threadId: ThreadId.make("child"),
      itemId: TurnItemId.make("edit"),
      revision: "1",
    };
    const store = useDiffPanelStore.getState();
    store.selectToolCall(ref, target);
    store.reconcileTurnSelection(ref, []);
    expect(useDiffPanelStore.getState().byThreadKey[scopedThreadKey(ref)]).toEqual({
      kind: "tool-call",
      ...target,
    });
    store.selectGitScope(ref, "branch");
    expect(useDiffPanelStore.getState().byThreadKey[scopedThreadKey(ref)]).toEqual({
      kind: "branch",
      baseRef: null,
    });
  });

  it("pins a task snapshot, toggles all-files mode, and restores the remembered branch base on clearTaskPin", () => {
    const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };
    const key = scopedThreadKey(ref);
    const store = useDiffPanelStore.getState();

    store.selectBranchBaseRef(ref, "origin/main");
    store.selectTaskPin(ref, {
      checklistItemId: "p3-6",
      taskLabel: "  Web Snapshot-Pinned DiffPanel  ",
      baseSha: " ac4e9c8587a3 ",
      files: [
        "apps/web/src/diffPanelStore.ts",
        "",
        "apps/web/src/diffPanelStore.ts",
        "apps/web/src/components/DiffPanel.tsx",
      ],
      root: "C:/Github/EgressCode",
      verifyCmd: "vp run typecheck",
      receiptId: "receipt-1",
    });

    expect(useDiffPanelStore.getState().byThreadKey[key]).toEqual({
      kind: "task-pin",
      checklistItemId: "p3-6",
      taskLabel: "Web Snapshot-Pinned DiffPanel",
      baseSha: "ac4e9c8587a3",
      files: ["apps/web/src/diffPanelStore.ts", "apps/web/src/components/DiffPanel.tsx"],
      root: "C:/Github/EgressCode",
      verifyCmd: "vp run typecheck",
      receiptId: "receipt-1",
      includeAllWorkspaceFiles: false,
    });
    expect(useDiffPanelStore.getState().branchBaseRefByThreadKey[key]).toBe("origin/main");

    store.setTaskPinIncludeAllFiles(ref, true);
    expect(useDiffPanelStore.getState().byThreadKey[key]).toMatchObject({
      kind: "task-pin",
      includeAllWorkspaceFiles: true,
    });

    store.clearTaskPin(ref);
    expect(useDiffPanelStore.getState().byThreadKey[key]).toEqual({
      kind: "branch",
      baseRef: "origin/main",
    });

    // Toggling includeAllWorkspaceFiles outside a task-pin is a no-op.
    store.setTaskPinIncludeAllFiles(ref, true);
    expect(useDiffPanelStore.getState().byThreadKey[key]).toEqual({
      kind: "branch",
      baseRef: "origin/main",
    });
  });

  it("queues and consumes session diff verification requests per thread", () => {
    const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };
    const key = scopedThreadKey(ref);
    const session = useDiffPanelSessionStore.getState();

    session.requestVerifyDiff(ref);
    expect(useDiffPanelSessionStore.getState().verifyRequestIdByThreadKey[key]).toBe(1);

    session.consumeVerifyRequest(ref, 999);
    expect(useDiffPanelSessionStore.getState().verifyRequestIdByThreadKey[key]).toBe(1);

    session.consumeVerifyRequest(ref, 1);
    expect(useDiffPanelSessionStore.getState().verifyRequestIdByThreadKey[key]).toBeUndefined();
  });

  it("refreshes a live tool-call target when its source item completes", () => {
    const target = {
      threadId: ThreadId.make("child"),
      itemId: TurnItemId.make("edit"),
      revision: "live",
    };
    const now = DateTime.makeUnsafe("2026-10-28T00:00:00Z");
    const row = {
      position: 0,
      visibility: "local" as const,
      sourceThreadId: target.threadId,
      sourceItemId: target.itemId,
      item: {
        id: target.itemId,
        threadId: target.threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "running" as const,
        title: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        type: "file_change" as const,
        fileName: "a.ts",
      },
    };
    expect(resolveToolCallDiffTarget(target, [row])).toBe(target);
    const completed = {
      ...row,
      item: { ...row.item, status: "completed" as const, completedAt: now },
    };
    expect(resolveToolCallDiffTarget(target, [completed])).toEqual({
      ...target,
      revision: DateTime.formatIso(now),
    });
    expect(
      resolveToolCallDiffTarget(target, [{ ...completed, sourceThreadId: ThreadId.make("other") }]),
    ).toBe(target);
    expect(resolveToolCallDiffTarget(target, [])).toBe(target);
  });

  it("retains fold choices when a panel consumer returns with fresh defaults", () => {
    const scopeKey = "environment-1:thread-1:branch";
    const defaults = new Set(["src/app.ts", "src/index.ts"]);
    useDiffPanelSessionStore.getState().updateCollapsedFileKeys(scopeKey, defaults, (current) => {
      const next = new Set(current);
      next.delete("src/app.ts");
      return next;
    });

    expect(useDiffPanelSessionStore.getState().collapsedFileKeysByScopeKey[scopeKey]).toEqual(
      new Set(["src/index.ts"]),
    );

    useDiffPanelSessionStore.getState().updateCollapsedFileKeys(scopeKey, new Set(), (current) => {
      const next = new Set(current);
      next.delete("src/index.ts");
      return next;
    });
    expect(useDiffPanelSessionStore.getState().collapsedFileKeysByScopeKey[scopeKey]).toEqual(
      new Set(),
    );

    useDiffPanelSessionStore
      .getState()
      .updateCollapsedFileKeys(scopeKey, defaults, (current) => current);
    expect(useDiffPanelSessionStore.getState().collapsedFileKeysByScopeKey[scopeKey]).toEqual(
      new Set(),
    );
    expect(defaults).toEqual(new Set(["src/app.ts", "src/index.ts"]));
  });
});
