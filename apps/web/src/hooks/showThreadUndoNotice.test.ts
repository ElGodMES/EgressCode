import { Cause } from "effect";
import { AsyncResult } from "effect/reactivity";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { toastManager } from "../components/ui/toast";
import { announce, cancelAnnouncement } from "../lib/announce";
import {
  releaseThreadUndoShortcut,
  showThreadUndoNotice,
  threadUndoClaimsShortcut,
  useThreadUndoNotice,
} from "./showThreadUndoNotice";
import * as ThreadUndo from "@egresscode/client-runtime/state/thread-undo";

vi.mock("../lib/announce", () => ({ announce: vi.fn(), cancelAnnouncement: vi.fn() }));

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.runAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function setup() {
  const add = vi.spyOn(toastManager, "add").mockReturnValue("error-toast");
  const undo = vi.fn(async () => AsyncResult.success(undefined));
  const claim = ThreadUndo.begin("pin", "env/thread");
  const options = { action: "Unpinned" as const, failureTitle: "Restore failed", undo, claim };
  return { add, undo, claim, options };
}

function notice() {
  const value = useThreadUndoNotice.getState().notice;
  if (!value) throw new Error("Undo notice is missing");
  return value;
}

describe("thread undo notice", () => {
  it("drops invalidated claims immediately and rejects a captured stale undo", async () => {
    const { undo, options } = setup();
    showThreadUndoNotice(options);
    const stale = notice();
    ThreadUndo.invalidate("pin", "env/thread");
    expect(useThreadUndoNotice.getState().notice).toBeNull();
    showThreadUndoNotice({ ...options, claim: ThreadUndo.begin("pin", "env/thread") });
    await stale.undo();
    expect(undo).not.toHaveBeenCalled();
    await notice().undo();
    expect(undo).toHaveBeenCalledOnce();
  });

  it("claims mod+z from text fields until the user types, then again for a new notice", () => {
    const { options } = setup();
    expect(threadUndoClaimsShortcut()).toBe(false);
    showThreadUndoNotice(options);
    expect(threadUndoClaimsShortcut()).toBe(true);
    releaseThreadUndoShortcut();
    expect(threadUndoClaimsShortcut()).toBe(false);
    showThreadUndoNotice({ ...options, claim: ThreadUndo.begin("pin", "env/next") });
    expect(threadUndoClaimsShortcut()).toBe(true);
  });

  it("stops claiming mod+z once nothing is left to undo", async () => {
    const { options } = setup();
    showThreadUndoNotice(options);
    await notice().undo();
    expect(threadUndoClaimsShortcut()).toBe(false);
    showThreadUndoNotice({ ...options, claim: ThreadUndo.begin("pin", "env/expiring") });
    vi.advanceTimersByTime(5_000);
    expect(threadUndoClaimsShortcut()).toBe(false);
  });

  it("announces each new summary once, and cancels it when the notice clears", async () => {
    const { options } = setup();
    vi.mocked(announce).mockClear();
    vi.mocked(cancelAnnouncement).mockClear();
    showThreadUndoNotice(options);
    expect(announce).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/^Unpinned 1 thread, /),
      "thread-undo-notice",
    );
    ThreadUndo.invalidate("pin", "env/other");
    expect(announce).toHaveBeenCalledOnce();
    showThreadUndoNotice({ ...options, claim: ThreadUndo.begin("pin", "env/second") });
    expect(announce).toHaveBeenLastCalledWith(
      expect.stringMatching(/^Unpinned 2 threads, /),
      "thread-undo-notice",
    );
    await notice().undo();
    expect(cancelAnnouncement).toHaveBeenCalledWith("thread-undo-notice");
  });

  it("announces that the undo happened, naming the undone action", async () => {
    const { options } = setup();
    showThreadUndoNotice(options);
    vi.mocked(announce).mockClear();
    await notice().undo();
    expect(announce).toHaveBeenCalledExactlyOnceWith("Undid unpin of 1 thread");
  });

  it("does not announce an undo that failed", async () => {
    const { options, add } = setup();
    showThreadUndoNotice({
      ...options,
      undo: async () => AsyncResult.failure(Cause.fail(new Error("offline"))),
    });
    vi.mocked(announce).mockClear();
    await notice().undo();
    expect(add).toHaveBeenCalledOnce();
    expect(announce).not.toHaveBeenCalled();
  });

  it("keeps the notice and claim live when blocked, then retries via the same notice", async () => {
    const { options, undo, add } = setup();
    const commit = vi.fn();
    let blocked: string | null = "The draft has new content.";
    showThreadUndoNotice({
      ...options,
      commit,
      undoBlockReason: () => blocked,
    });
    const captured = notice();
    vi.mocked(announce).mockClear();

    await captured.undo();
    expect(add).toHaveBeenCalledOnce();
    expect(undo).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
    expect(announce).not.toHaveBeenCalled();
    expect(useThreadUndoNotice.getState().notice).toBe(captured);

    blocked = null;
    await captured.undo();
    expect(undo).toHaveBeenCalledOnce();
    expect(commit).not.toHaveBeenCalled();
    expect(useThreadUndoNotice.getState().notice).toBeNull();
    expect(announce).toHaveBeenCalledExactlyOnceWith("Undid unpin of 1 thread");
  });

  it("undoes ready entries in a group while keeping blocked entries retriable", async () => {
    const add = vi.spyOn(toastManager, "add").mockReturnValue("error-toast");
    const firstUndo = vi.fn(async () => AsyncResult.success(undefined));
    const firstCommit = vi.fn();
    let firstBlocked: string | null = "First has new content.";
    const secondUndo = vi.fn(async () => AsyncResult.success(undefined));
    const secondCommit = vi.fn();

    showThreadUndoNotice({
      action: "Discarded",
      failureTitle: "Failed to restore draft",
      claim: ThreadUndo.begin("discard", "env/first"),
      undo: firstUndo,
      commit: firstCommit,
      undoBlockReason: () => firstBlocked,
    });
    showThreadUndoNotice({
      action: "Discarded",
      failureTitle: "Failed to restore draft",
      claim: ThreadUndo.begin("discard", "env/second"),
      undo: secondUndo,
      commit: secondCommit,
    });
    const captured = notice();
    expect(captured.count).toBe(2);
    vi.mocked(announce).mockClear();

    await captured.undo();
    expect(secondUndo).toHaveBeenCalledOnce();
    expect(firstUndo).not.toHaveBeenCalled();
    expect(firstCommit).not.toHaveBeenCalled();
    expect(secondCommit).not.toHaveBeenCalled();
    expect(add).toHaveBeenCalledOnce();
    expect(useThreadUndoNotice.getState().notice).toMatchObject({ action: "Discarded", count: 1 });
    expect(announce).toHaveBeenCalledWith("Undid discard of 1 draft");

    firstBlocked = null;
    await captured.undo();
    expect(firstUndo).toHaveBeenCalledOnce();
    expect(secondUndo).toHaveBeenCalledOnce();
    expect(firstCommit).not.toHaveBeenCalled();
    expect(useThreadUndoNotice.getState().notice).toBeNull();
  });

  it("preserves original expiry after a refusal and ignores a stale retry", async () => {
    const { options, undo } = setup();
    const commit = vi.fn();
    showThreadUndoNotice({
      ...options,
      commit,
      undoBlockReason: () => "Still blocked.",
    });
    const captured = notice();

    vi.advanceTimersByTime(3_000);
    await captured.undo();
    expect(useThreadUndoNotice.getState().notice).not.toBeNull();
    expect(commit).not.toHaveBeenCalled();

    vi.advanceTimersByTime(2_000);
    expect(useThreadUndoNotice.getState().notice).toBeNull();
    expect(commit).toHaveBeenCalledOnce();

    await captured.undo();
    expect(undo).not.toHaveBeenCalled();
    expect(commit).toHaveBeenCalledOnce();
  });

  it("releases only the superseded backup on conflict and keeps the replacement live", async () => {
    const add = vi.spyOn(toastManager, "add").mockReturnValue("error-toast");
    const firstCommit = vi.fn();
    const firstUndo = vi.fn(async () => AsyncResult.success(undefined));
    const secondCommit = vi.fn();
    const secondUndo = vi.fn(async () => AsyncResult.success(undefined));

    showThreadUndoNotice({
      action: "Discarded",
      failureTitle: "Failed to restore draft",
      claim: ThreadUndo.begin("discard", "env/same"),
      undo: firstUndo,
      commit: firstCommit,
      undoBlockReason: () => "New content exists.",
    });
    const stale = notice();
    await stale.undo();
    expect(add).toHaveBeenCalledOnce();
    expect(firstCommit).not.toHaveBeenCalled();

    showThreadUndoNotice({
      action: "Discarded",
      failureTitle: "Failed to restore draft",
      claim: ThreadUndo.begin("discard", "env/same"),
      undo: secondUndo,
      commit: secondCommit,
    });
    expect(firstCommit).toHaveBeenCalledOnce();
    expect(secondCommit).not.toHaveBeenCalled();

    await stale.undo();
    expect(firstUndo).not.toHaveBeenCalled();
    expect(secondUndo).not.toHaveBeenCalled();

    await notice().undo();
    expect(secondUndo).toHaveBeenCalledOnce();
    expect(secondCommit).not.toHaveBeenCalled();
    expect(firstCommit).toHaveBeenCalledOnce();
  });
});
